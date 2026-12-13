// One-off: copy every Cove table from the current database to the target
// database. It refuses to run unless both URLs are set, and it checks the row
// counts at the end. Credentials stay in the environment and never print.
import pg from 'pg';
import { TABLES } from './tables.mjs';

const sourceUrl = String(process.env.SOURCE_DATABASE_URL ?? '').trim();
const targetUrl = String(process.env.TARGET_DATABASE_URL ?? '').trim();
if (!sourceUrl || !targetUrl) {
  console.error('Set SOURCE_DATABASE_URL and TARGET_DATABASE_URL.');
  process.exit(1);
}

const ssl = { rejectUnauthorized: true };
const source = new pg.Client({ connectionString: sourceUrl, ssl });
const target = new pg.Client({ connectionString: targetUrl, ssl });
await source.connect();
await target.connect();

const sourceTables = new Set(
  (
    await source.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
    )
  ).rows.map((row) => row.table_name),
);
for (const table of TABLES) {
  if (!sourceTables.has(table)) throw new Error(`The source has no ${table} table.`);
}
// A new table that is not in TABLES would be copied by nobody and lost after
// the switch. Fail before touching the target instead.
const extraTables = [...sourceTables].filter((table) => !TABLES.includes(table)).sort();
if (extraTables.length) {
  throw new Error(`The source has tables not in TABLES: ${extraTables.join(', ')}`);
}

// One repeatable-read snapshot on the source, and one transaction on the
// target. A row written during the copy cannot make the two halves disagree,
// and a failed copy leaves the target exactly as it was.
await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
await target.query('BEGIN');

try {
  await target.query(
    `TRUNCATE TABLE ${TABLES.map((table) => `"${table}"`).join(', ')} RESTART IDENTITY CASCADE`,
  );

  let total = 0;
  for (const table of TABLES) {
    const sourceColumns = (
      await source.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
        [table],
      )
    ).rows.map((row) => row.column_name);
    const targetColumns = new Set(
      (
        await target.query(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1`,
          [table],
        )
      ).rows.map((row) => row.column_name),
    );
    const missing = sourceColumns.filter((column) => !targetColumns.has(column));
    if (missing.length) throw new Error(`${table} is missing in the target: ${missing.join(', ')}`);
    const columns = sourceColumns.filter((column) => targetColumns.has(column));
    const quoted = columns.map((column) => `"${column}"`).join(', ');
    const result = await source.query(`SELECT ${quoted} FROM "${table}"`);

    for (let start = 0; start < result.rows.length; start += 100) {
      const rows = result.rows.slice(start, start + 100);
      const params = [];
      const values = rows
        .map((row) => {
          const holders = columns.map((column) => {
            params.push(row[column]);
            return `$${params.length}`;
          });
          return `(${holders.join(', ')})`;
        })
        .join(', ');
      await target.query(`INSERT INTO "${table}" (${quoted}) VALUES ${values}`, params);
    }
    total += result.rows.length;
    console.log(`${table}: ${result.rows.length} rows`);
  }

  for (const table of TABLES) {
    const expected = (await source.query(`SELECT COUNT(*)::int AS n FROM "${table}"`)).rows[0].n;
    const actual = (await target.query(`SELECT COUNT(*)::int AS n FROM "${table}"`)).rows[0].n;
    if (expected !== actual) throw new Error(`${table}: expected ${expected}, copied ${actual}`);
  }

  await target.query('COMMIT');
  await source.query('COMMIT');
  console.log(`Copied ${total} rows. Every table matches the source snapshot.`);
} catch (error) {
  await target.query('ROLLBACK').catch(() => undefined);
  await source.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally {
  await source.end().catch(() => undefined);
  await target.end().catch(() => undefined);
}
