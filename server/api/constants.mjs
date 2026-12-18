// Shared limits and constants for the API route helpers.

export const now = () => Date.now();
export const MAX_MESSAGE = 4000;
export const MAX_IMAGE = 10 * 1024 * 1024;
export const MAX_VIDEO = 8 * 1024 * 1024;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// `message` is a picture inside a chat and `video` is a clip in a chat, so
// both are kept instead of being replaced by the next upload.
export const IMAGE_KINDS = new Set([
  'avatar',
  'banner',
  'icon',
  // A wide picture at the top of a server settings page.
  'server-banner',
  // A wide picture behind the app, chosen in Appearance settings.
  'background',
  'message',
  'video',
  // A document or any other file sent in a chat.
  'file',
  // Bot pictures use their own kinds so uploading one does not replace the
  // owner's personal avatar or banner (the route keeps one live image per kind).
  'bot-avatar',
  'bot-banner',
  // A custom emoji a server can use as :name:.
  'emoji',
  // A server sticker sent on its own as a message.
  'sticker',
  // A short audio clip the server soundboard plays into a voice room.
  'sound',
]);
export const CONTACT_TOPICS = new Set(['privacy', 'terms', 'rules', 'security', 'other']);
export const MAX_NOTE = 500;
/** The only reasons a report can carry. */
export const REPORT_REASONS = new Set([
  'spam',
  'harassment',
  'hate',
  'sexual',
  'violence',
  'scam',
  'other',
]);
