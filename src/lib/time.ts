const day = 24 * 60 * 60 * 1000;

export function timeOfDay(ms: number) {
  // Discord writes "8:00 PM", not "08:00 PM".
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** The short stamp beside a name: Today, Yesterday, or a numeric date. */
export function messageStamp(ms: number) {
  const date = new Date(ms);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const yesterday = new Date(today.getTime() - day).toDateString() === date.toDateString();
  if (sameDay) return `Today at ${timeOfDay(ms)}`;
  if (yesterday) return `Yesterday at ${timeOfDay(ms)}`;
  return date.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric', year: 'numeric' });
}

export function fullStamp(ms: number) {
  const date = new Date(ms);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const yesterday = new Date(today.getTime() - day).toDateString() === date.toDateString();
  const time = timeOfDay(ms);
  if (sameDay) return `Today at ${time}`;
  if (yesterday) return `Yesterday at ${time}`;
  return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })} at ${time}`;
}

export function dayLabel(ms: number) {
  const date = new Date(ms);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const yesterday = new Date(today.getTime() - day).toDateString() === date.toDateString();
  if (sameDay) return 'Today';
  if (yesterday) return 'Yesterday';
  return date.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
}

export function sentAgo(ms: number) {
  const diff = Date.now() - ms;
  if (diff < 60_000) return 'a few seconds ago';
  if (diff < 60 * 60_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < day) return `${Math.floor(diff / (60 * 60_000))} h ago`;
  return `${Math.floor(diff / day)} d ago`;
}
