// The tags the public directory offers. The server checks the same list in
// server/directoryTags.mjs, so keep the two in step.

export const DIRECTORY_TAGS = [
  'gaming',
  'music',
  'tech',
  'art',
  'study',
  'sports',
  'community',
  'voice',
] as const;

export type DirectoryTag = (typeof DIRECTORY_TAGS)[number];

/** "gaming" reads better as "Gaming" in a chip. */
export function tagLabel(tag: string): string {
  return tag.charAt(0).toUpperCase() + tag.slice(1);
}
