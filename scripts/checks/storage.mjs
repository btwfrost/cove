// Warn before Postgres fills with pictures. When R2 is set, media rows shrink
// to a key and this number stays small. A weekly run opens one issue if not.
//
//   DATABASE_URL=... npm run check:storage
//   COVE_STORAGE_ALERT_BYTES=1073741824 ...   # 1 GiB, the default
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
const configured = Number(process.env.COVE_STORAGE_ALERT_BYTES);
const limit =
  Number.isFinite(configured) && configured > 0 ? configured : 1024 * 1024 * 1024;

const client = new pg.Client({
  connectionString: url,
  ssl: /sslmode=(require|verify-ca|verify-full)|neon\.tech|prisma\.io/.test(url)
    ? { rejectUnauthorized: true }
    : undefined,
});
await client.connect();
const result = await client.query(
  `SELECT
     COUNT(*)::int AS rows,
     COUNT(*) FILTER (WHERE url IS NULL)::int AS in_db,
     COALESCE(SUM(size) FILTER (WHERE url IS NULL), 0)::bigint AS db_bytes,
     COALESCE(SUM(size) FILTER (WHERE url IS NOT NULL), 0)::bigint AS r2_bytes
   FROM media`,
);
await client.end();

const row = result.rows[0];
const dbMb = Number(row.db_bytes) / 1024 / 1024;
const r2Mb = Number(row.r2_bytes) / 1024 / 1024;
console.log(
  `media: ${row.rows} row(s); Postgres ${dbMb.toFixed(1)} MB (${row.in_db}); R2 ${r2Mb.toFixed(1)} MB.`,
);
if (Number(row.db_bytes) > limit) {
  console.error(
    `Postgres media is above the alert limit (${(limit / 1024 / 1024).toFixed(0)} MB). ` +
      'Run scripts/migrate-media-r2.mjs after setting the R2 variables.',
  );
  process.exit(1);
}
console.log('storage is below the alert limit');
