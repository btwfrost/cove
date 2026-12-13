// The tags a server may carry in the public directory. One list for the server,
// so a value the client offers is always the value the server accepts.

export const DIRECTORY_TAGS = [
  'gaming',
  'music',
  'tech',
  'art',
  'study',
  'sports',
  'community',
  'voice',
];

/** Keep known tags only, in list order, at most three. */
export function cleanTags(value) {
  if (!Array.isArray(value)) return [];
  const wanted = new Set(
    value
      .map((entry) => String(entry ?? '').trim().toLowerCase())
      .filter((entry) => DIRECTORY_TAGS.includes(entry)),
  );
  return DIRECTORY_TAGS.filter((tag) => wanted.has(tag)).slice(0, 3);
}
