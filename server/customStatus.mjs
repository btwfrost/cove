// Discord-style custom status: one short line of text and an optional emoji.
// Kept pure so the rules can be checked without a server or a database.

export const MAX_CUSTOM_STATUS_TEXT = 128;
const MAX_CUSTOM_STATUS_EMOJI = 16;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Clean both halves of a custom status. Empty strings mean "not set". */
export function cleanCustomStatus(text, emoji) {
  const cleanText =
    typeof text === 'string'
      ? text.replace(CONTROL, '').replace(/\s+/g, ' ').trim().slice(0, MAX_CUSTOM_STATUS_TEXT)
      : '';
  // Emoji can be several code points (skin tone, flags, family sequences), so
  // count code points instead of UTF-16 units and keep a sensible cap.
  const cleanEmoji =
    typeof emoji === 'string'
      ? Array.from(emoji.replace(CONTROL, '').trim()).slice(0, MAX_CUSTOM_STATUS_EMOJI).join('')
      : '';
  return { text: cleanText, emoji: cleanEmoji };
}

/** The public shape, or null when neither part is set. */
export function customStatusOf(text, emoji) {
  const safeText = typeof text === 'string' ? text : '';
  const safeEmoji = typeof emoji === 'string' ? emoji : '';
  if (!safeText && !safeEmoji) return null;
  return { text: safeText, emoji: safeEmoji || null };
}
