/**
 * Name rules for people, servers, channels and roles.
 *
 * One place decides what a name may look like, so the API and the smoke tests
 * cannot drift apart. Every check returns `{ ok: true, value }` or
 * `{ ok: false, error }` with one plain sentence.
 */

const USERNAME_MIN = 3;
const USERNAME_MAX = 20;
const USERNAME_PATTERN = /^[a-z0-9._-]+$/;

const DISPLAY_MIN = 2;
const DISPLAY_MAX = 32;
const GUILD_MIN = 2;
const GUILD_MAX = 32;
const CHANNEL_MAX = 24;
const ROLE_MAX = 24;

/** Names that look official. A person may not take them. */
const RESERVED = new Set([
  'admin',
  'administrator',
  'owner',
  'root',
  'system',
  'support',
  'staff',
  'mod',
  'moderator',
  'cove',
  'official',
  'help',
  'security',
  'billing',
  'api',
  'ghost',
  'deleted',
]);

/**
 * Words refused in every name. `word` means the whole name must equal it (so
 * "Grape" and "Scunthorpe" stay usable); `sub` means the name may not contain
 * it at all (so padding with dots or dashes cannot hide it).
 */
const BLOCKED = [
  { word: 'nazi', mode: 'sub' },
  { word: 'hitler', mode: 'sub' },
  { word: 'nigger', mode: 'sub' },
  { word: 'nigga', mode: 'sub' },
  { word: 'faggot', mode: 'sub' },
  { word: 'retard', mode: 'sub' },
  { word: 'whore', mode: 'sub' },
  { word: 'bitch', mode: 'sub' },
  { word: 'kike', mode: 'sub' },
  { word: 'tranny', mode: 'sub' },
  { word: 'childporn', mode: 'sub' },
  { word: 'rape', mode: 'word' },
  { word: 'rapist', mode: 'word' },
  { word: 'fuck', mode: 'word' },
  { word: 'shit', mode: 'word' },
  { word: 'cunt', mode: 'word' },
  { word: 'fag', mode: 'word' },
  { word: 'spic', mode: 'word' },
  { word: 'chink', mode: 'word' },
  { word: 'cp', mode: 'word' },
  { word: 'porn', mode: 'word' },
];

const LEET = new Map([
  ['0', 'o'],
  ['1', 'i'],
  ['3', 'e'],
  ['4', 'a'],
  ['5', 's'],
  ['7', 't'],
  ['@', 'a'],
  ['$', 's'],
]);

/** Lower case, no accents, no zero-width characters, leet letters undone. */
function flatten(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .toLowerCase()
    .replace(/[0-9@$]/g, (char) => LEET.get(char) ?? char);
}

/** The letters and numbers only, used to see through dots, dashes and spaces. */
function tight(value) {
  return flatten(value).replace(/[^a-z]/g, '');
}

/** True when the name carries a refused word. */
function hasBlockedWord(value) {
  const joined = tight(value);
  if (!joined) return false;
  for (const entry of BLOCKED) {
    if (entry.mode === 'sub' && joined.includes(entry.word)) return true;
    if (entry.mode === 'word' && joined === entry.word) return true;
  }
  return false;
}

/** True when the name is a reserved word, alone or split by separators. */
function isReserved(value) {
  return RESERVED.has(tight(value));
}

function plain(value) {
  return typeof value === 'string'
    ? value
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
}

function refusal(value, kind) {
  if (isReserved(value)) {
    return `${kind} cannot be “${plain(value)}”. That name is kept for the operator.`;
  }
  if (hasBlockedWord(value)) {
    return `That ${kind.toLowerCase()} is not allowed. Pick another one.`;
  }
  return null;
}

export function cleanUsername(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw.length < USERNAME_MIN) {
    return { ok: false, error: `Username must be at least ${USERNAME_MIN} characters.` };
  }
  if (raw.length > USERNAME_MAX) {
    return { ok: false, error: `Username must be ${USERNAME_MAX} characters or fewer.` };
  }
  if (!USERNAME_PATTERN.test(raw)) {
    return { ok: false, error: 'Username may use letters, numbers, dots, dashes and underscores.' };
  }
  const refused = refusal(raw, 'Username');
  if (refused) return { ok: false, error: refused };
  return { ok: true, value: raw };
}

export function cleanDisplayName(value) {
  const text = plain(value);
  if (!text) return { ok: false, error: 'Give a display name.' };
  if (text.length < DISPLAY_MIN) {
    return { ok: false, error: `Display name must be at least ${DISPLAY_MIN} characters.` };
  }
  if (text.length > DISPLAY_MAX) {
    return { ok: false, error: `Display name must be ${DISPLAY_MAX} characters or fewer.` };
  }
  if (/[<>`]/.test(text)) {
    return { ok: false, error: 'Display name cannot use <, > or backticks.' };
  }
  const refused = refusal(text, 'Display name');
  if (refused) return { ok: false, error: refused };
  return { ok: true, value: text };
}

export function cleanGuildName(value) {
  const text = plain(value);
  if (text.length < GUILD_MIN) {
    return { ok: false, error: `Give the server a name (${GUILD_MIN} letters or more).` };
  }
  if (text.length > GUILD_MAX) {
    return { ok: false, error: `Server name must be ${GUILD_MAX} characters or fewer.` };
  }
  const refused = refusal(text, 'Server name');
  if (refused) return { ok: false, error: refused };
  return { ok: true, value: text };
}

/** Channel names keep the existing lowercase-dash look. */
export function cleanChannelName(value) {
  const text = plain(value)
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, CHANNEL_MAX);
  if (!text) return { ok: false, error: 'Channel needs a name.' };
  const refused = refusal(text, 'Channel name');
  if (refused) return { ok: false, error: refused };
  return { ok: true, value: text };
}

/** Voice rooms keep their capital letters and spaces. */
export function cleanVoiceName(value) {
  const text = plain(value).slice(0, CHANNEL_MAX);
  if (!text) return { ok: false, error: 'Channel needs a name.' };
  const refused = refusal(text, 'Channel name');
  if (refused) return { ok: false, error: refused };
  return { ok: true, value: text };
}

/** A server nickname can be one character, and is cleared with an empty value. */
export function cleanNickname(value) {
  const text = plain(value);
  if (!text) return { ok: false, error: 'Give a nickname, or clear it to use your name.' };
  if (text.length > DISPLAY_MAX) {
    return { ok: false, error: `Nickname must be ${DISPLAY_MAX} characters or fewer.` };
  }
  if (/[<>`]/.test(text)) {
    return { ok: false, error: 'Nickname cannot use <, > or backticks.' };
  }
  const refused = refusal(text, 'Nickname');
  if (refused) return { ok: false, error: refused };
  return { ok: true, value: text };
}

export function cleanRoleName(value) {
  const text = plain(value).slice(0, ROLE_MAX);
  if (!text) return { ok: false, error: 'Give the role a name.' };
  const refused = refusal(text, 'Role name');
  if (refused) return { ok: false, error: refused };
  return { ok: true, value: text };
}

/** Limits the client shows, so it does not have to guess them. */
export const NAME_POLICY = {
  usernameMin: USERNAME_MIN,
  usernameMax: USERNAME_MAX,
  displayMin: DISPLAY_MIN,
  displayMax: DISPLAY_MAX,
  guildMin: GUILD_MIN,
  guildMax: GUILD_MAX,
  channelMax: CHANNEL_MAX,
  roleMax: ROLE_MAX,
};
