// Move pictures and files that live in Postgres into the private R2 bucket.
//
// The app already writes new media to R2 when the four R2 variables are set;
// this command moves the old rows. It copies the bytes first, then clears the
// Postgres bytes in the same row. Running it twice is safe: a row with a key is
// skipped, and a repeated key overwrites the same object.
//
//   node --env-file=.env scripts/migrate-media-r2.mjs
//   node --env-file=.env scripts/migrate-media-r2.mjs --dry-run
//
// Run a backup first. The documents in docs/R2.md have the full steps.
import pg from 'pg';
import { putObject, r2Config } from '../server/r2.mjs';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
const config = r2Config();
if (!config) {
  console.error('Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET first.');
  process.exit(1);
}

const dryRun = process.argv.includes('--dry-run');
const BATCH = 100;

const client = new pg.Client({
  connectionString: url,
  ssl: /sslmode=(require|verify-ca|verify-full)|neon\.tech|prisma\.io/.test(url)
    ? { rejectUnauthorized: true }
    : undefined,
});
await client.connect();

const before = await client.query(
  `SELECT COUNT(*)::int AS rows, COALESCE(SUM(size), 0)::bigint AS bytes
     FROM media WHERE url IS NULL AND bytes IS NOT NULL`,
);
const stored = before.rows[0];
console.log(
  `${stored.rows} row(s), ${(Number(stored.bytes) / 1024 / 1024).toFixed(1)} MB still in Postgres.`,
);

if (dryRun) {
  const estimate = await client.query(
    `SELECT COUNT(*)::int AS rows, COALESCE(SUM(size), 0)::bigint AS bytes
       FROM media WHERE url IS NOT NULL`,
  );
  console.log(
    `Dry run: ${estimate.rows[0].rows} row(s), ${(Number(estimate.rows[0].bytes) / 1024 / 1024).toFixed(1)} MB are already in R2.`,
  );
  await client.end();
  process.exit(0);
}

let moved = 0;
let movedBytes = 0;
const failures = [];

for (;;) {
  const batch = await client.query(
    `SELECT id, mime, size, bytes FROM media
      WHERE url IS NULL AND bytes IS NOT NULL
      ORDER BY created_at
      LIMIT $1`,
    [BATCH],
  );
  if (batch.rows.length === 0) break;
  let movedThisBatch = 0;

  for (const row of batch.rows) {
    const key = `media/${row.id}`;
    try {
      await putObject(key, row.bytes, { contentType: row.mime });
      const updated = await client.query(
        'UPDATE media SET url = $1, bytes = NULL WHERE id = $2 AND url IS NULL',
        [key, row.id],
      );
      if (updated.rowCount !== 1) {
        console.log(`skip ${row.id} (another run stored it)`);
        continue;
      }
      moved += 1;
      movedThisBatch += 1;
      movedBytes += Number(row.size ?? row.bytes.length);
      if (moved % 25 === 0) {
        console.log(`moved ${moved} (${(movedBytes / 1024 / 1024).toFixed(1)} MB)`);
      }
    } catch (error) {
      failures.push(`${row.id}: ${error.message}`);
      console.error(`FAIL ${row.id}: ${error.message}`);
    }
  }
  // Every row in this batch failed. A later run can try again; staying here
  // would copy the same failures forever.
  if (movedThisBatch === 0) break;
}

await client.end();
console.log(
  `Done. ${moved} row(s), ${(movedBytes / 1024 / 1024).toFixed(1)} MB moved to ${config.bucket}.`,
);
if (failures.length) {
  console.error(`${failures.length} row(s) stayed in Postgres. Run the command again.`);
  process.exit(1);
}
