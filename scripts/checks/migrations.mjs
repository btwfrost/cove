// Checks the versioned database migrations on two scratch databases:
// a fresh install, and an old install upgraded in place.
import pg from 'pg';
import { applyMigrations, listMigrations } from '../../server/migrations.mjs';
import { TABLES } from '../tables.mjs';

const source = String(process.env.DATABASE_URL ?? '').trim();
if (!source) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
const local = /@(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(source);
if (!local && process.env.COVE_MIGRATION_TEST !== '1') {
  console.error('Use a disposable local Postgres, or set COVE_MIGRATION_TEST=1 for a disposable test database.');
  process.exit(1);
}

const ssl = local ? false : { rejectUnauthorized: true };
const stamp = Date.now().toString(36);
const freshName = `cove_mig_fresh_${stamp}`;
const upgradeName = `cove_mig_upgrade_${stamp}`;
let failures = 0;

function note(ok, label, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

function withDatabase(url, name) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

async function connect(url) {
  const client = new pg.Client({ connectionString: url, ssl });
  await client.connect();
  return client;
}

const migrations = listMigrations();
let admin = null;
try {
  admin = await connect(source);
  for (const name of [freshName, upgradeName]) {
    await admin.query(`CREATE DATABASE "${name}"`);
  }

  const fresh = await connect(withDatabase(source, freshName));
  try {
    const first = await applyMigrations(fresh);
    note(first === migrations.length, 'a fresh database applies every migration', `${first}/${migrations.length}`);
    const records = await fresh.query('SELECT version FROM schema_migrations ORDER BY version');
    note(
      records.rows.map((row) => row.version).join(',') === migrations.map((m) => m.version).join(','),
      'schema_migrations lists every version in order',
    );
    const checksums = await fresh.query('SELECT checksum FROM schema_migrations');
    note(
      checksums.rows.every((row) => /^[a-f0-9]{64}$/.test(String(row.checksum ?? ''))),
      'every applied migration records its checksum',
    );
    const columns = await fresh.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'users'
          AND column_name IN ('suspended_at', 'suspended_until', 'suspension_reason', 'suspended_by')`,
    );
    note(columns.rowCount === 4, 'the safety columns exist in users', `${columns.rowCount}/4`);
    const guardColumns = await fresh.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'users'
          AND column_name IN ('totp_last_step', 'stripe_subscription_event_at')`,
    );
    note(guardColumns.rowCount === 2, 'the audit guard columns exist in users', `${guardColumns.rowCount}/2`);
    const audit = await fresh.query("SELECT to_regclass('operator_audit') AS name");
    note(Boolean(audit.rows[0]?.name), 'operator_audit table exists');
    const schemaTables = (
      await fresh.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
            AND table_name <> 'schema_migrations'`,
      )
    ).rows.map((row) => row.table_name);
    const missingTables = schemaTables.filter((name) => !TABLES.includes(name));
    const extraTables = TABLES.filter((name) => !schemaTables.includes(name));
    note(
      missingTables.length === 0 && extraTables.length === 0,
      'the backup table list covers every schema table',
      [
        missingTables.length ? `missing ${missingTables.join(', ')}` : '',
        extraTables.length ? `not in schema ${extraTables.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('; '),
    );
    const positions = new Map(TABLES.map((name, index) => [name, index]));
    const foreignKeys = await fresh.query(
      `SELECT tc.table_name AS child, ccu.table_name AS parent
         FROM information_schema.table_constraints tc
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
          AND ccu.constraint_schema = tc.constraint_schema
        WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'`,
    );
    const outOfOrder = foreignKeys.rows
      .filter(({ child, parent }) => child !== parent && positions.has(child) && positions.has(parent))
      .filter(({ child, parent }) => positions.get(parent) > positions.get(child))
      .map(({ child, parent }) => `${child} before ${parent}`);
    note(
      outOfOrder.length === 0,
      'the backup table order puts parent tables first',
      outOfOrder.join('; '),
    );
    const second = await applyMigrations(fresh);
    note(second === 0, 'a second run applies nothing', String(second));
  } finally {
    await fresh.end().catch(() => undefined);
  }

  const upgrade = await connect(withDatabase(source, upgradeName));
  try {
    await upgrade.query(migrations[0].sql);
    await upgrade.query(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ('mig-user', 'mig_user', 'Mig User', 'x', '#123456', '0001', 'online', $1)`,
      [Date.now()],
    );
    const before = await upgrade.query("SELECT to_regclass('schema_migrations') AS name");
    note(!before.rows[0]?.name, 'an old database starts without a migration record');
    const applied = await applyMigrations(upgrade);
    note(applied === migrations.length, 'an old database upgrades with every migration', `${applied}/${migrations.length}`);
    const row = await upgrade.query(
      "SELECT username, suspended_at, totp_last_step, stripe_subscription_event_at FROM users WHERE id = 'mig-user'",
    );
    note(
      row.rows[0]?.username === 'mig_user' &&
        row.rows[0]?.suspended_at === null &&
        row.rows[0]?.totp_last_step === null &&
        Number(row.rows[0]?.stripe_subscription_event_at) === 0,
      'existing rows survive the upgrade',
    );
  } finally {
    await upgrade.end().catch(() => undefined);
  }
} catch (error) {
  note(false, 'the migration check ran', error.message);
} finally {
  if (admin) {
    for (const name of [freshName, upgradeName]) {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
    }
    await admin.end().catch(() => undefined);
  }
}

console.log(failures === 0 ? 'migration checks passed' : `${failures} migration check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
