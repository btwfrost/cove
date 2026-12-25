// AutoMod rules: checked before a channel or forum message is stored.
//
// A rule matches text, invite links, mention counts or generic links. The
// most serious matching rule decides the action: timeout beats block, and
// block beats alert (log only and allow). Owners, admins, made roles with
// manageMessages and bot accounts are exempt.
import { all, one, run } from './db.mjs';
import { auditLog } from './api/moderation.mjs';
import { channelAccess } from './perms.mjs';
import { broadcastGuild } from './hub.mjs';
import { broadcastChannel } from './hub.mjs';
import { noteVoiceEvictions, postEveryPeer } from './bus.mjs';
import { guildVoiceEntries, leaveGuildRooms } from './rooms.mjs';

export const AUTOMOD_KINDS = ['keyword', 'invite', 'mentions', 'link'];
export const AUTOMOD_ACTIONS = ['alert', 'block', 'timeout'];
export const AUTOMOD_TIMEOUTS = [60, 300, 1440, 10080];
export const MAX_AUTOMOD_RULES = 25;

const INVITE_PATTERN =
  /(?:discord(?:app)?\.(?:gg|com\/invite)\/|(?:^|\/)(?:invite|i)\/)[a-z0-9-]{2,}/i;
const MENTION_PATTERN = /(^|[^\w@])@([a-zA-Z0-9_.-]{2,32}|everyone|here)/g;
const LINK_PATTERN = /https?:\/\/|www\.[a-z0-9-]+\.[a-z]{2,}/i;

function cleanLine(value, max = 80) {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
    : '';
}

/** Words are kept lowercase and de-duplicated, one per line in storage. */
export function normalizeWords(value) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(/[\n,]+/);
  const words = [];
  const seen = new Set();
  for (const item of raw) {
    const word = cleanLine(String(item ?? '').toLowerCase(), 40);
    if (!word || seen.has(word)) continue;
    seen.add(word);
    words.push(word);
    if (words.length >= 30) break;
  }
  return words;
}

export function parseRuleInput(body, existing = null) {
  const name = cleanLine(String(body?.name ?? ''), 60);
  if (name.length < 1) return { ok: false, error: 'Give the rule a name.' };
  if (/[<>`]/.test(name)) return { ok: false, error: 'Rule name cannot use <, > or backticks.' };
  const kind = String(body?.kind ?? '');
  if (!AUTOMOD_KINDS.includes(kind)) return { ok: false, error: 'Pick a rule type.' };
  const action = String(body?.action ?? '');
  if (!AUTOMOD_ACTIONS.includes(action)) return { ok: false, error: 'Pick an action.' };

  let words = [];
  let threshold = 5;
  if (kind === 'keyword') {
    words = normalizeWords(body?.words);
    if (!words.length) return { ok: false, error: 'Add at least one word or phrase to match.' };
    if (words.join('\n').length > 1200) return { ok: false, error: 'Use fewer or shorter phrases.' };
  }
  if (kind === 'mentions') {
    threshold = Number(body?.threshold ?? 5);
    if (!Number.isInteger(threshold) || threshold < 2 || threshold > 25) {
      return { ok: false, error: 'Pick a mention count between 2 and 25.' };
    }
  }
  let timeoutMinutes = null;
  if (action === 'timeout') {
    timeoutMinutes = Number(body?.timeoutMinutes ?? 60);
    if (!AUTOMOD_TIMEOUTS.includes(timeoutMinutes)) {
      return { ok: false, error: 'Pick a timeout between 1 hour and 1 week.' };
    }
  }
  const enabled =
    body?.enabled === undefined ? (existing ? Boolean(existing.enabled) : true) : Boolean(body.enabled);
  return {
    ok: true,
    value: {
      name,
      kind,
      words: words.join('\n'),
      threshold,
      action,
      timeout_minutes: timeoutMinutes,
      enabled,
    },
  };
}

export function ruleView(row) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    words: row.words ? String(row.words).split('\n').filter(Boolean) : [],
    threshold: Number(row.threshold) || 5,
    action: row.action,
    timeoutMinutes: row.timeout_minutes == null ? null : Number(row.timeout_minutes),
    enabled: Boolean(row.enabled),
    createdAt: Number(row.created_at) || null,
  };
}

/** True when a piece of text matches a stored rule. */
export function ruleMatches(rule, content) {
  const text = String(content ?? '');
  if (!text) return false;
  if (rule.kind === 'keyword') {
    const plain = text.toLowerCase().replace(/\s+/g, ' ');
    const words = Array.isArray(rule.words)
      ? rule.words
      : String(rule.words ?? '').split('\n');
    return words.some((word) => word && plain.includes(word.toLowerCase()));
  }
  if (rule.kind === 'invite') return INVITE_PATTERN.test(text);
  if (rule.kind === 'link') return LINK_PATTERN.test(text);
  if (rule.kind === 'mentions') {
    const count = (text.match(MENTION_PATTERN) ?? []).length;
    return count >= (Number(rule.threshold) || 5);
  }
  return false;
}

/** Picks the most serious matching rule. Earlier rules win ties. */
export function pickMatchingRule(rules, content) {
  const rank = { alert: 1, block: 2, timeout: 3 };
  let best = null;
  for (const rule of rules ?? []) {
    if (!ruleMatches(rule, content)) continue;
    if (!best || (rank[rule.action] ?? 0) > (rank[best.action] ?? 0)) best = rule;
  }
  return best;
}

/** Applies a timeout for an AutoMod rule and removes the member from voice. */
export async function applyAutoModTimeout(guildId, userId, minutes, ruleName) {
  const until = Date.now() + minutes * 60_000;
  await run(
    `INSERT INTO guild_timeouts (guild_id, user_id, until, moderator_id, created_at)
     VALUES ($1, $2, $3, NULL, $4)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET
       until = EXCLUDED.until, moderator_id = NULL, created_at = EXCLUDED.created_at`,
    [guildId, userId, until, Date.now()],
  );
  const captured = await guildVoiceEntries(guildId, userId);
  const leftRooms = await leaveGuildRooms(userId, guildId);
  noteVoiceEvictions(leftRooms.length);
  for (const entry of captured.entries) {
    await broadcastChannel(entry.channelId, guildId, {
      type: 'voice:leave',
      channelId: entry.channelId,
      userId,
    });
  }
  void postEveryPeer('/internal/evict-voice', { guildId, userId }).catch(() => undefined);
  await broadcastGuild(guildId, { type: 'guild:members', guildId });
  return until;
}

/**
 * Checks the guild's enabled rules against one message. Returns null when the
 * message may pass, or `{ status, error }` when AutoMod refused it.
 */
export async function enforceAutoMod({ channel, user, content, targetName = null, rules = null }) {
  if (!channel || !channel.guild_id || !String(content ?? '').trim()) return null;
  if (user?.is_bot === true || user?.isBot === true) return null;
  const staff = await channelAccess(channel.id, channel.guild_id, user.id, 'manageMessages');
  if (staff.ok) return null;

  // A channel post loads the guild's rules with its other member checks and
  // passes them in, so the same rows need no second database read.
  const rows = Array.isArray(rules)
    ? rules
    : await all(
        'SELECT * FROM guild_automod_rules WHERE guild_id = $1 AND enabled = TRUE ORDER BY created_at ASC',
        [channel.guild_id],
      );
  if (!rows.length) return null;
  const rule = pickMatchingRule(rows, content);
  if (!rule) return null;

  const name =
    targetName ||
    (
      await one(
        `SELECT COALESCE(NULLIF(m.nickname, ''), u.display_name) AS name
           FROM guild_members m JOIN users u ON u.id = m.user_id
          WHERE m.guild_id = $1 AND m.user_id = $2`,
        [channel.guild_id, user.id],
      )
    )?.name ||
    user.displayName ||
    user.display_name ||
    user.username ||
    'Member';

  if (rule.action === 'alert') {
    await auditLog(channel.guild_id, null, 'automod_alert', user.id, name, `Rule “${rule.name}” matched`);
    return null;
  }
  if (rule.action === 'block') {
    await auditLog(channel.guild_id, null, 'automod_block', user.id, name, `Rule “${rule.name}” matched`);
    return { status: 403, error: `AutoMod blocked this message: ${rule.name}.` };
  }
  if (rule.action === 'timeout') {
    const minutes = AUTOMOD_TIMEOUTS.includes(Number(rule.timeout_minutes))
      ? Number(rule.timeout_minutes)
      : 60;
    await applyAutoModTimeout(channel.guild_id, user.id, minutes, rule.name);
    await auditLog(
      channel.guild_id,
      null,
      'automod_timeout',
      user.id,
      name,
      `Rule “${rule.name}” matched · ${minutes} minutes`,
    );
    return {
      status: 403,
      error: `AutoMod timed you out for ${minutes} minutes: ${rule.name}.`,
    };
  }
  return null;
}
