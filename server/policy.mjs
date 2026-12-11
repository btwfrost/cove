// Slow mode and message retention: two small server rules that do not belong
// in the main API file.
//
// Slow mode is a guard in front of the message route. Retention is a hourly
// delete of old messages for servers that asked for it.
import { all, one, run } from './db.mjs';
import { readToken, userByToken } from './auth.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
/** @type {Map<string, number>} */
const lastPost = new Map();

async function manager(guildId, userId, needs) {
  const row = await one('SELECT role FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
    guildId,
    userId,
  ]);
  if (!row) return false;
  if (row.role === 'owner') return true;
  if (row.role === 'admin') return needs !== 'owner';
  return false;
}

async function prune() {
  try {
    const guilds = await all('SELECT id, retention_days FROM guilds WHERE retention_days IS NOT NULL');
    for (const guild of guilds) {
      const days = Number(guild.retention_days);
      if (!Number.isFinite(days) || days < 1) continue;
      const cutoff = Date.now() - days * DAY_MS;
      // A fresh reply under an old parent must survive: unhook it first, so the
      // cascade does not take a young message with its old parent.
      await run(
        `UPDATE messages SET parent_id = NULL
          WHERE parent_id IN (
            SELECT id FROM messages
             WHERE created_at < $1
               AND channel_id IN (SELECT id FROM channels WHERE guild_id = $2)
          )`,
        [cutoff, guild.id],
      );
      await run(
        `DELETE FROM messages
          WHERE created_at < $1
            AND channel_id IN (SELECT id FROM channels WHERE guild_id = $2)`,
        [cutoff, guild.id],
      );
    }
  } catch {
    // A missing column on a fresh boot is fine; the next run tries again.
  }
}

export async function initPolicy() {
  try {
    await run('ALTER TABLE channels ADD COLUMN IF NOT EXISTS slowmode_seconds INTEGER NOT NULL DEFAULT 0');
    await run('ALTER TABLE guilds ADD COLUMN IF NOT EXISTS retention_days INTEGER');
  } catch {
    // Leave it to the schema file if this host refuses the change.
  }
  setInterval(() => void prune(), 60 * 60 * 1000).unref();
  void prune();
}

export function createPolicy(express) {
  const router = express.Router();

  // Slow mode runs before the real message route and only refuses; it never
  // answers a request itself on success.
  router.post('/channels/:channelId/messages', async (req, res, next) => {
    try {
      const user = await userByToken(readToken(req));
      if (!user) return next();
      const channel = await one(
        'SELECT id, guild_id, slowmode_seconds FROM channels WHERE id = $1',
        [req.params.channelId],
      );
      const seconds = Number(channel?.slowmode_seconds ?? 0);
      if (!channel || seconds <= 0) return next();
      const key = `${user.id}:${channel.id}`;
      const last = lastPost.get(key) ?? 0;
      const wait = seconds * 1000 - (Date.now() - last);
      if (wait > 0) {
        res.status(429).json({ error: `Slow mode: wait ${Math.ceil(wait / 1000)} s.` });
        return;
      }
      lastPost.set(key, Date.now());
      return next();
    } catch {
      return next();
    }
  });

  router.get('/channels/:channelId/slowmode', async (req, res) => {
    const user = await userByToken(readToken(req));
    if (!user) return res.status(401).json({ error: 'Sign in first.' });
    const row = await one('SELECT id, guild_id, slowmode_seconds FROM channels WHERE id = $1', [
      req.params.channelId,
    ]);
    if (!row) return res.status(404).json({ error: 'No such channel.' });
    const member = await one('SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
      row.guild_id,
      user.id,
    ]);
    if (!member) return res.status(403).json({ error: 'Not your server.' });
    res.json({ slowmodeSeconds: Number(row.slowmode_seconds ?? 0) });
  });

  router.patch('/channels/:channelId/slowmode', async (req, res) => {
    const user = await userByToken(readToken(req));
    if (!user) return res.status(401).json({ error: 'Sign in first.' });
    const channel = await one('SELECT guild_id FROM channels WHERE id = $1', [req.params.channelId]);
    if (!channel) return res.status(404).json({ error: 'No such channel.' });
    if (!(await manager(channel.guild_id, user.id, 'admin'))) {
      return res.status(403).json({ error: 'Only an owner or admin can set slow mode.' });
    }
    const value = Number(req.body?.seconds);
    const allowed = [0, 5, 10, 30, 60];
    if (!allowed.includes(value)) {
      return res.status(400).json({ error: 'Pick 0, 5, 10, 30 or 60 seconds.' });
    }
    await run('UPDATE channels SET slowmode_seconds = $1 WHERE id = $2', [value, channel.id ?? req.params.channelId]);
    res.json({ ok: true, seconds: value });
  });

  router.get('/guilds/:guildId/retention', async (req, res) => {
    const user = await userByToken(readToken(req));
    if (!user) return res.status(401).json({ error: 'Sign in first.' });
    const member = await one('SELECT 1 FROM guild_members WHERE guild_id = $1 AND user_id = $2', [
      req.params.guildId,
      user.id,
    ]);
    if (!member) return res.status(403).json({ error: 'Not your server.' });
    const row = await one('SELECT retention_days FROM guilds WHERE id = $1', [req.params.guildId]);
    const days = row?.retention_days ?? 0;
    res.json({ retentionDays: Number(days) || 0 });
  });

  router.patch('/guilds/:guildId/retention', async (req, res) => {
    const user = await userByToken(readToken(req));
    if (!user) return res.status(401).json({ error: 'Sign in first.' });
    if (!(await manager(req.params.guildId, user.id, 'admin'))) {
      return res.status(403).json({ error: 'Only an owner or admin can set this.' });
    }
    const value = Number(req.body?.days);
    const allowed = [0, 30, 90, 365];
    if (!allowed.includes(value)) {
      return res.status(400).json({ error: 'Pick off, 30, 90 or 365 days.' });
    }
    await run('UPDATE guilds SET retention_days = $1 WHERE id = $2', [
      value === 0 ? null : value,
      req.params.guildId,
    ]);
    res.json({ ok: true, days: value });
  });

  return router;
}
