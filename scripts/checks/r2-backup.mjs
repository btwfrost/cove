// Checks that a backup carries R2 media objects and that restore puts them
// back either in R2 or in Postgres when R2 is not set.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import pg from 'pg';
import { applyMigrations } from '../../server/migrations.mjs';

const source = String(process.env.DATABASE_URL ?? '').trim();
if (!source) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
const local = /@(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(source);
if (!local && process.env.COVE_R2_BACKUP_TEST !== '1') {
  console.error('Use a disposable local Postgres, or set COVE_R2_BACKUP_TEST=1 for a disposable test database.');
  process.exit(1);
}

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const ssl = local ? false : { rejectUnauthorized: true };
const stamp = Date.now().toString(36).slice(-6);
const sourceName = `cove_r2_src_${stamp}`;
const r2Name = `cove_r2_r2_${stamp}`;
const pgName = `cove_r2_pg_${stamp}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-r2-check-'));
const mediaId = crypto.randomUUID();
const userId = crypto.randomUUID();
const operatorUserId = crypto.randomUUID();
const suspendedUserId = crypto.randomUUID();
const guildId = crypto.randomUUID();
const auditId = crypto.randomUUID();
const seedAt = Date.now();
const suspendedUntil = seedAt + 24 * 60 * 60 * 1000;
const timeoutUntil = seedAt + 3 * 60 * 60 * 1000;
const suspensionReason = 'Backup order test';
const banReason = 'Safety backup ban';
const mediaKey = `media/${mediaId}`;
const mediaBytes = Buffer.from('Cove R2 backup test bytes \u0000\u00ff\u0010 end', 'utf8');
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

async function checkSafetyRestore(client, label) {
  const suspended = await client.query(
    `SELECT u.id, u.suspended_at, u.suspended_until, u.suspension_reason, u.suspended_by,
            op.username AS operator_username, op.display_name AS operator_name
       FROM users u LEFT JOIN users op ON op.id = u.suspended_by
      WHERE u.id = $1`,
    [suspendedUserId],
  );
  const row = suspended.rows[0];
  note(
    row?.suspended_by === operatorUserId &&
      Number(row?.suspended_at) === seedAt &&
      Number(row?.suspended_until) === suspendedUntil &&
      row?.suspension_reason === suspensionReason &&
      row?.operator_username === `r2op_${stamp}` &&
      row?.operator_name === 'R2 Operator',
    `${label} keeps the full suspension record and operator link`,
  );
  const audit = await client.query(
    `SELECT actor_id, actor_name, action, target_type, target_id, target_name, reason, detail
       FROM operator_audit WHERE id = $1`,
    [auditId],
  );
  const auditRow = audit.rows[0];
  note(
    auditRow?.actor_id === operatorUserId &&
      auditRow?.actor_name === 'R2 Operator' &&
      auditRow?.action === 'suspend_user' &&
      auditRow?.target_type === 'user' &&
      auditRow?.target_id === suspendedUserId &&
      auditRow?.target_name === `@r2sus_${stamp}` &&
      auditRow?.reason === suspensionReason &&
      auditRow?.detail === 'Suspended for 24 hour(s)',
    `${label} keeps the operator audit entry`,
  );
  const ban = await client.query(
    `SELECT banned_by, reason, created_at FROM guild_bans
      WHERE guild_id = $1 AND user_id = $2`,
    [guildId, suspendedUserId],
  );
  note(
    ban.rows[0]?.banned_by === operatorUserId &&
      ban.rows[0]?.reason === banReason &&
      Number(ban.rows[0]?.created_at) === seedAt,
    `${label} keeps the server ban and its moderator`,
  );
  const timeout = await client.query(
    `SELECT moderator_id, until, created_at FROM guild_timeouts
      WHERE guild_id = $1 AND user_id = $2`,
    [guildId, userId],
  );
  note(
    timeout.rows[0]?.moderator_id === operatorUserId &&
      Number(timeout.rows[0]?.until) === timeoutUntil &&
      Number(timeout.rows[0]?.created_at) === seedAt,
    `${label} keeps the server timeout and its moderator`,
  );
  const dangling = await client.query(
    `SELECT count(*)::int AS n FROM users u
       LEFT JOIN users op ON op.id = u.suspended_by
      WHERE u.suspended_by IS NOT NULL AND op.id IS NULL`,
  );
  note(
    Number(dangling.rows[0]?.n ?? 0) === 0,
    `${label} leaves no suspension pointing at a missing operator`,
  );
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

const objects = new Map();
const bucketPath = (key) => `/cove-test/${key}`;
const s3 = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (req.method === 'PUT') {
      objects.set(pathname, Buffer.concat(chunks));
      res.statusCode = 200;
      res.end();
      return;
    }
    if (req.method === 'GET') {
      const data = objects.get(pathname);
      if (!data) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('content-length', String(data.length));
      res.end(data);
      return;
    }
    if (req.method === 'DELETE') {
      objects.delete(pathname);
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 405;
    res.end();
  });
});
await new Promise((resolve) => s3.listen(0, '127.0.0.1', resolve));
const s3Port = s3.address().port;
const r2Env = {
  R2_ACCOUNT_ID: 'test-account',
  R2_ACCESS_KEY_ID: 'test-key',
  R2_SECRET_ACCESS_KEY: 'test-secret',
  R2_BUCKET: 'cove-test',
  R2_ENDPOINT: `http://127.0.0.1:${s3Port}`,
};
const noR2 = {
  R2_ACCOUNT_ID: '',
  R2_ACCESS_KEY_ID: '',
  R2_SECRET_ACCESS_KEY: '',
  R2_BUCKET: '',
  R2_ENDPOINT: '',
};

let admin = null;
try {
  admin = await connect(source);
  for (const name of [sourceName, r2Name, pgName]) {
    await admin.query(`CREATE DATABASE "${name}"`);
  }

  const sourceUrl = withDatabase(source, sourceName);
  const r2Url = withDatabase(source, r2Name);
  const pgUrl = withDatabase(source, pgName);
  for (const url of [sourceUrl, r2Url, pgUrl]) {
    const client = await connect(url);
    try {
      await applyMigrations(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  const sourceClient = await connect(sourceUrl);
  try {
    await sourceClient.query(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, 'R2 Owner', 'x', '#3ee0bb', '1000', 'online', $3)`,
      [userId, `r2_${stamp}`, seedAt],
    );
    // The operator row is created later than the suspended row and uses a
    // custom username. Backup must still write the operator first so the
    // suspended_by foreign key restores cleanly.
    await sourceClient.query(
      `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
       VALUES ($1, $2, 'R2 Operator', 'x', '#3ee0bb', '1001', 'online', $3),
              ($4, $5, 'R2 Suspended', 'x', '#3ee0bb', '1002', 'online', $6)`,
      [
        operatorUserId,
        `r2op_${stamp}`,
        seedAt + 60_000,
        suspendedUserId,
        `r2sus_${stamp}`,
        seedAt,
      ],
    );
    await sourceClient.query(
      `UPDATE users
          SET suspended_at = $1, suspended_until = $2, suspension_reason = $3,
              suspended_by = $4
        WHERE id = $5`,
      [seedAt, suspendedUntil, suspensionReason, operatorUserId, suspendedUserId],
    );
    await sourceClient.query(
      `INSERT INTO guilds (id, name, icon_color, owner_id, created_at)
       VALUES ($1, 'R2 Safety Server', '#3ee0bb', $2, $3)`,
      [guildId, userId, seedAt],
    );
    await sourceClient.query(
      `INSERT INTO guild_bans (guild_id, user_id, banned_by, reason, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [guildId, suspendedUserId, operatorUserId, banReason, seedAt],
    );
    await sourceClient.query(
      `INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [guildId, userId, timeoutUntil, operatorUserId, seedAt],
    );
    await sourceClient.query(
      `INSERT INTO operator_audit
         (id, actor_id, actor_name, action, target_type, target_id, target_name, reason, detail, created_at)
       VALUES ($1, $2, 'R2 Operator', 'suspend_user', 'user', $3, $4, $5, $6, $7)`,
      [
        auditId,
        operatorUserId,
        suspendedUserId,
        `@r2sus_${stamp}`,
        suspensionReason,
        'Suspended for 24 hour(s)',
        seedAt,
      ],
    );
    await sourceClient.query(
      `INSERT INTO media (id, owner_id, kind, mime, bytes, url, size, created_at, name)
       VALUES ($1, $2, 'image', 'image/png', NULL, $3, $4, $5, 'test.png')`,
      [mediaId, userId, mediaKey, mediaBytes.length, Date.now()],
    );
    // One row in tables that older backups used to skip.
    await sourceClient.query(
      `INSERT INTO guild_templates (id, owner_id, name, structure, created_at)
       VALUES ('tpl-test', $1, 'Test template', '{}'::jsonb, $2)`,
      [userId, Date.now()],
    );
    await sourceClient.query(
      `INSERT INTO metric_once (day, name, key) VALUES ('2026-01-01', 'test', 'one')`,
    );
    await sourceClient.query(
      `INSERT INTO login_events (id, user_id, device, created_at)
       VALUES ('login-test', $1, 'test browser', $2)`,
      [userId, Date.now()],
    );
    await sourceClient.query(
      `INSERT INTO message_drafts (user_id, scope, content, updated_at)
       VALUES ($1, 'channel:test', 'Draft text', $2)`,
      [userId, Date.now()],
    );
    await sourceClient.query(
      `INSERT INTO mail_health (id, last_ok, last_at, last_error) VALUES (1, TRUE, $1, NULL)`,
      [Date.now()],
    );
  } finally {
    await sourceClient.end().catch(() => undefined);
  }
  objects.set(bucketPath(mediaKey), mediaBytes);

  const backupDir = path.join(work, 'backup');
  const backup = await run(process.execPath, ['scripts/backup.mjs'], {
    DATABASE_URL: sourceUrl,
    BACKUP_DIR: backupDir,
    ...r2Env,
  });
  note(backup.code === 0, 'a backup with R2 media finishes', backup.output.trim().split('\n').at(-1));
  if (backup.code !== 0) throw new Error(backup.output);
  const file = fs.readdirSync(backupDir).find((name) => name.endsWith('.ndjson.gz'));
  note(Boolean(file), 'a backup file was written');
  if (!file) throw new Error('no backup file');
  const filePath = path.join(backupDir, file);
  const lines = zlib
    .gunzipSync(fs.readFileSync(filePath))
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const userLines = lines.filter((entry) => entry.table === 'users');
  const operatorIndex = userLines.findIndex((entry) => entry.row.id === operatorUserId);
  const suspendedIndex = userLines.findIndex((entry) => entry.row.id === suspendedUserId);
  note(
    operatorIndex !== -1 && suspendedIndex !== -1 && operatorIndex < suspendedIndex,
    'backup writes the suspended_by operator before the suspended user',
  );
  const safetyLines = (table) => lines.filter((entry) => entry.table === table);
  note(
    safetyLines('operator_audit').some((entry) => entry.row.id === auditId) &&
      safetyLines('guild_bans').some(
        (entry) => entry.row.guild_id === guildId && entry.row.user_id === suspendedUserId,
      ) &&
      safetyLines('guild_timeouts').some(
        (entry) => entry.row.guild_id === guildId && entry.row.user_id === userId,
      ),
    'backup includes the safety audit, ban and timeout records',
  );
  const mediaEntry = lines.find((entry) => entry.media);
  note(Boolean(mediaEntry), 'the backup includes the R2 media object');
  note(
    mediaEntry?.media?.key === mediaKey &&
      Buffer.compare(Buffer.from(mediaEntry.media.bytes, 'base64'), mediaBytes) === 0,
    'the backup media bytes match the bucket object',
  );

  const failDir = path.join(work, 'backup-no-r2');
  const failBackup = await run(process.execPath, ['scripts/backup.mjs'], {
    DATABASE_URL: sourceUrl,
    BACKUP_DIR: failDir,
    ...noR2,
  });
  const failFiles = fs.existsSync(failDir)
    ? fs.readdirSync(failDir).filter((name) => name.endsWith('.ndjson.gz'))
    : [];
  note(
    failBackup.code !== 0 && failFiles.length === 0,
    'a backup refuses to finish when R2 rows have no R2 settings',
    String(failBackup.code),
  );

  objects.clear();
  const restoreR2 = await run(process.execPath, ['scripts/restore.mjs', filePath], {
    RESTORE_DATABASE_URL: r2Url,
    ...r2Env,
  });
  note(restoreR2.code === 0, 'restore to an R2 target finishes', restoreR2.output.trim().split('\n').at(-1));
  if (restoreR2.code !== 0) throw new Error(restoreR2.output);
  const putBack = objects.get(bucketPath(mediaKey));
  note(
    Boolean(putBack) && Buffer.compare(putBack, mediaBytes) === 0,
    'restore uploads the media object to R2',
  );
  const r2Check = await connect(r2Url);
  try {
    const row = await r2Check.query('SELECT url, bytes FROM media WHERE id = $1', [mediaId]);
    note(row.rows[0]?.url === mediaKey && row.rows[0]?.bytes == null, 'the restored R2 row keeps its key');
    await checkSafetyRestore(r2Check, 'R2 restore');
  } finally {
    await r2Check.end().catch(() => undefined);
  }

  const restorePg = await run(process.execPath, ['scripts/restore.mjs', filePath], {
    RESTORE_DATABASE_URL: pgUrl,
    ...noR2,
  });
  note(restorePg.code === 0, 'restore without R2 finishes', restorePg.output.trim().split('\n').at(-1));
  if (restorePg.code !== 0) throw new Error(restorePg.output);
  const pgCheck = await connect(pgUrl);
  try {
    const row = await pgCheck.query('SELECT url, bytes FROM media WHERE id = $1', [mediaId]);
    note(
      row.rows[0]?.url === null &&
        row.rows[0]?.bytes != null &&
        Buffer.compare(row.rows[0].bytes, mediaBytes) === 0,
      'restore without R2 puts the media bytes back in Postgres',
    );
    const restoredSuspended = await pgCheck.query(
      'SELECT suspended_by FROM users WHERE id = $1',
      [suspendedUserId],
    );
    note(
      restoredSuspended.rows[0]?.suspended_by === operatorUserId,
      'restore keeps the suspended user link',
    );
    await checkSafetyRestore(pgCheck, 'Postgres restore');
    const carried = await pgCheck.query(
      `SELECT (SELECT count(*) FROM guild_templates)::int AS templates,
              (SELECT count(*) FROM metric_once)::int AS metrics,
              (SELECT count(*) FROM login_events)::int AS logins,
              (SELECT count(*) FROM message_drafts)::int AS drafts,
              (SELECT count(*) FROM mail_health)::int AS mail`,
    );
    const counts = carried.rows[0] ?? {};
    note(
      counts.templates === 1 &&
        counts.metrics === 1 &&
        counts.logins === 1 &&
        counts.drafts === 1 &&
        counts.mail === 1,
      'restore carries the newly covered tables',
      JSON.stringify(counts),
    );
  } finally {
    await pgCheck.end().catch(() => undefined);
  }

  const occupied = await run(process.execPath, ['scripts/restore.mjs', filePath], {
    RESTORE_DATABASE_URL: pgUrl,
    RESTORE_FORCE: '',
    ...noR2,
  });
  note(
    occupied.code !== 0 && /already has data/.test(occupied.output),
    'restore refuses a target that already has data',
    String(occupied.code),
  );
} catch (error) {
  note(false, 'the R2 backup check ran', error.message);
} finally {
  if (admin) {
    for (const name of [sourceName, r2Name, pgName]) {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
    }
    await admin.end().catch(() => undefined);
  }
  s3.close();
  fs.rmSync(work, { recursive: true, force: true });
}

console.log(failures === 0 ? 'R2 backup checks passed' : `${failures} R2 backup check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
