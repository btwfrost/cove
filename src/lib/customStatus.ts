export type CustomStatusValue = {
  text?: string | null;
  emoji?: string | null;
};

/** One short line for a member list, profile card or the user panel. */
export function customStatusLabel(status?: CustomStatusValue | null): string {
  if (!status) return '';
  const emoji = typeof status.emoji === 'string' ? status.emoji.trim() : '';
  const text = typeof status.text === 'string' ? status.text.trim() : '';
  return [emoji, text].filter(Boolean).join(' ');
}
