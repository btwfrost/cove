// One place for free text that reaches Postgres. Control bytes go, because
// Postgres rejects \u0000 as invalid UTF-8 and a rejected promise used to end
// the process.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Message text: newlines stay, control bytes go. */
export function messageText(value) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(CONTROL, '')
    .trim();
}

/** A single line of text, such as a search word. */
export function plainText(value, max = 80) {
  return String(value ?? '')
    .replace(CONTROL, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
