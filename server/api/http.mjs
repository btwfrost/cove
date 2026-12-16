// Small response and text-cleaning helpers shared by the API routes.

export function fail(res, status, error) {
  res.status(status).json({ error });
}

/** A single-line text value with control bytes removed and a length cap. */
export function clean(text, max) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** A message body for the contact form: newlines kept, control bytes gone. */
export function contactText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, 4000);
}
