# Backup and restore

Cove writes one gzipped file with every table, one JSON line per row. The
backup command is `npm run backup`; `BACKUP_DIR` changes where the file goes
(default `backups/`). Keep the files off the machine that runs the database.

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

4. Start the app against the new database, sign in, and open a few old
   messages and pictures. The pictures are in the restored rows unless the
   bucket holds them; copy the R2 objects separately if R2 was on.

## The monthly drill

`.github/workflows/restore-drill.yml` runs `npm run check:restore` on the first
day of every month, and by hand from the Actions tab. It:

- takes a real backup of `DATABASE_URL`;
- makes a scratch database on `RESTORE_DATABASE_URL`;
- restores the file, compares every table's row count, and starts the app
  against the copy;
- drops the scratch database.

Add the live database as the repository secret `COVE_DATABASE_URL`. The
workflow uses a throwaway Postgres service as the restore target, so the live
database is only read. It sets `COVE_RESTORE_DRILL=1` because the source is
remote; without that flag the script refuses a non-local source.

The backup row counts include every table in `scripts/tables.mjs`. If a new
table is added there, the drill covers it too.
