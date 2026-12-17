# Backup and restore

Cove writes one gzipped file with every table and every R2 media object, one
JSON line per row or object. The backup command is `npm run backup`;
`BACKUP_DIR` changes where the file goes (default `backups/`). Keep the files
off the machine that runs the database.

When the source has `media` rows that point at R2, the backup needs the
`R2_*` variables to read those objects. Without them it exits 1 and does not
finish the archive.

## Restore into a new database

1. Make an empty Postgres database. Do not point this at the live database.
2. Set `RESTORE_DATABASE_URL` to the new database.
3. Run the restore:

   ```bash
   RESTORE_DATABASE_URL=postgres://user:pass@host/newdb \
     node scripts/restore.mjs backups/2026-12-14T08-32-36-748Z-cove.ndjson.gz
   ```

   `DATABASE_URL` is not read by this command, so a stray value cannot point
   the restore at the live database.

   It refuses a database that already has rows. `RESTORE_FORCE=1` skips that
   check, for a retry after a partial run.

   Set the same `R2_*` variables on the restore command to upload archived
   media objects back to their bucket keys. Without any R2 variables, restore
   writes the media bytes into Postgres and clears the bucket key, so the
   pictures still load. Uploaded objects happen after the table rows; if an
   upload fails, run the same command again with `RESTORE_FORCE=1` (existing
   rows are skipped and the media objects are uploaded again). Restore warns
   when the database has R2 keys that are missing from the archive.

4. Start the app against the new database, sign in, and open a few old
   messages and pictures. Restore has already put R2 objects back into the
   bucket or into Postgres bytes; copy any warned missing objects separately.

## The monthly drill

`.github/workflows/restore-drill.yml` runs `npm run check:restore` on the first
day of every month, and by hand from the Actions tab. It:

- takes a real backup of `DATABASE_URL`;
- makes a scratch database on `RESTORE_DATABASE_URL`;
- restores the file, compares every table's row count, and starts the app
  against the copy;
- drops the scratch database.

Add the live database as the repository secret `COVE_DATABASE_URL`. When
pictures live in R2, also add `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY` and `R2_BUCKET`; the workflow needs them to copy the
media objects into the backup. The workflow uses a throwaway Postgres service
as the restore target, so the live database is only read. It sets
`COVE_RESTORE_DRILL=1` because the source is remote; without that flag the
script refuses a non-local source. The drill clears the R2 variables for the
restore step, so restore puts archived media into the scratch database and
does not write to the production bucket.

The backup row counts include every table in `scripts/tables.mjs`. If a new
table is added there, the drill covers it too. The local media backup check is
`npm run check:r2-backup`.
