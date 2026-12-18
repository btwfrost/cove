// Gateway intents. A bot chooses which event families it wants to receive.
// The bitmask is stored on the bot row and checked before a dispatch is saved
// or replayed.
export const BOT_INTENTS = Object.freeze({
  MESSAGES: 1,
  INTERACTIONS: 2,
});

export const ALL_BOT_INTENTS =
  BOT_INTENTS.MESSAGES | BOT_INTENTS.INTERACTIONS;

export const DEFAULT_BOT_INTENTS = ALL_BOT_INTENTS;

/** Keeps only known intent bits. Unknown or missing values use the default. */
export function normalizeIntents(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_BOT_INTENTS;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) return DEFAULT_BOT_INTENTS;
  return number & ALL_BOT_INTENTS;
}

/** Validates an intents value sent by a developer or bot. */
export function sanitizeIntents(value) {
  if (typeof value === 'boolean' || value === null || value === '') {
    return { error: 'Intents must be a whole number bitmask.' };
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || (number & ~ALL_BOT_INTENTS) !== 0) {
    return { error: 'Intents must be a bitmask of 0 to 3: messages (1) and interactions (2).' };
  }
  return { intents: number };
}

export function intentNames(value) {
  const intents = normalizeIntents(value);
  const names = [];
  if (intents & BOT_INTENTS.MESSAGES) names.push('messages');
  if (intents & BOT_INTENTS.INTERACTIONS) names.push('interactions');
  return names;
}

/** The intent bit an event needs, or 0 when the event is always delivered. */
export function intentForEvent(event) {
  if (String(event).startsWith('MESSAGE_')) return BOT_INTENTS.MESSAGES;
  if (String(event).startsWith('INTERACTION_')) return BOT_INTENTS.INTERACTIONS;
  return 0;
}

export function allowsEvent(intents, event) {
  const bit = intentForEvent(event);
  if (bit === 0) return true;
  return (normalizeIntents(intents) & bit) !== 0;
}
