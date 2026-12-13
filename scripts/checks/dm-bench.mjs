// Benchmarks the DM list against a disposable local Postgres.
//
//   DATABASE_URL=postgres://... npm run bench:dm
//
// The script adds 100 conversations with 100 messages each, plus one file on
// every newest message. It measures the current one-query list and the old
// four-queries-per-row shape, then removes every row it added.
import { all, closeDb, initDb, one, run } from '../../server/db.mjs';
import { dmList, dmPayload } from '../../server/dm.mjs';

const url = String(process.env.DATABASE_URL ?? '').trim();
if (!url) {
  console.error('Set DATABASE_URL to a disposable Postgres.');
  process.exit(1);
}
const local = /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(url);
if (!local && process.env.COVE_DM_BENCH !== '1') {
  console.error('This writes test rows. Set COVE_DM_BENCH=1 to allow a remote database.');
  process.exit(1);
}

// A per-run prefix makes cleanup safe in a database that people also use.
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const PREFIX = `dmbench_${RUN}_`;
const now = Date.now();

async function clean() {
  await run('DELETE FROM users WHERE username LIKE $1', [`${PREFIX}%`]);
}

async function seed() {
  await clean();
  await run(
    `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, status, created_at)
     SELECT gen_random_uuid()::text, $1 || g, 'DM Bench ' || g, 'x', '#3ee0bb', '1000', 'offline', $2
       FROM generate_series(1, 101) g`,
    [PREFIX, now],
  );
  const viewer = await one('SELECT id FROM users WHERE username = $1', [`${PREFIX}1`]);
  if (!viewer) throw new Error('benchmark viewer was not created');

  await run(
    `INSERT INTO dms (id, user_a, user_b, created_at)
     SELECT gen_random_uuid()::text, $1, peer.id, $2 - (row_number() OVER (ORDER BY peer.username))::bigint * 1000
       FROM users peer
      WHERE peer.username LIKE $3 AND peer.id <> $1`,
    [viewer.id, now, `${PREFIX}%`],
  );

  await run(
    `INSERT INTO dm_messages (id, dm_id, author_id, content, created_at)
     SELECT gen_random_uuid()::text, d.id, d.user_b, 'bench message ' || m, d.created_at + m::bigint * 1000
       FROM dms d
       CROSS JOIN generate_series(1, 100) m
      WHERE d.user_a = $1`,
    [viewer.id],
  );

  await run(
    `INSERT INTO dm_reads (dm_id, user_id, last_read_at)
     SELECT d.id, $1, d.created_at + 50000
       FROM dms d
      WHERE d.user_a = $1
      ORDER BY d.created_at
      LIMIT 50`,
    [viewer.id],
  );

  await run(
    `INSERT INTO media (id, owner_id, kind, mime, bytes, size, created_at, name)
     SELECT gen_random_uuid()::text, d.user_b, 'file', 'text/plain', decode('00', 'hex'), 1, $2, 'bench-note.txt'
       FROM dms d
      WHERE d.user_a = $1`,
    [viewer.id, now],
  );

  await run(
    `UPDATE dm_messages m
        SET media_id = med.id, media_ids = ARRAY[med.id]
       FROM dms d, media med
      WHERE d.user_a = $1
        AND m.dm_id = d.id
        AND med.owner_id = d.user_b
        AND m.created_at = (
          SELECT MAX(last.created_at) FROM dm_messages last WHERE last.dm_id = d.id
        )`,
    [viewer.id],
  );

  return viewer.id;
}

async function oldDmList(viewerId) {
  const rows = await all(
    `SELECT d.*,
            COALESCE((SELECT MAX(m.created_at) FROM dm_messages m WHERE m.dm_id = d.id), d.created_at) AS sort_at
       FROM dms d
      WHERE (d.user_a = $1 OR d.user_b = $1)
        AND NOT EXISTS (
          SELECT 1 FROM blocks b
           WHERE (b.blocker_id = $1 AND b.blocked_id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END)
              OR (b.blocked_id = $1 AND b.blocker_id = CASE WHEN d.user_a = $1 THEN d.user_b ELSE d.user_a END)
        )
      ORDER BY sort_at DESC
      LIMIT 100`,
    [viewerId],
  );
  return Promise.all(rows.map((row) => dmPayload(row, viewerId)));
}

async function measure(name, fn, iterations) {
  await fn();
  const times = [];
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now();
    const rows = await fn();
    times.push(performance.now() - started);
    if (rows.length !== 100) throw new Error(`${name} returned ${rows.length} rows, expected 100`);
  }
  times.sort((a, b) => a - b);
  return {
    name,
    median: times[Math.floor(times.length / 2)],
    p95: times[Math.min(times.length - 1, Math.floor(times.length * 0.95))],
    min: times[0],
    max: times[times.length - 1],
  };
}

try {
  await initDb();
  const viewerId = await seed();
  const current = await measure('current', () => dmList(viewerId), 10);
  const old = await measure('four queries per row', () => oldDmList(viewerId), 3);

  console.log('DM list benchmark: 100 conversations, 10,000 messages, 100 files');
  for (const result of [current, old]) {
    console.log(
      `${result.name.padEnd(20)} median ${result.median.toFixed(1)} ms  p95 ${result.p95.toFixed(1)} ms  min ${result.min.toFixed(1)}  max ${result.max.toFixed(1)}`,
    );
  }
  console.log(
    `speedup: ${(old.median / Math.max(current.median, 0.01)).toFixed(1)}x on the median`,
  );
} finally {
  await clean().catch(() => undefined);
  await closeDb().catch(() => undefined);
}
