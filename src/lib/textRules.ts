/** Discord trims sentence punctuation and unmatched closing brackets off links. */
export function splitLink(raw: string) {
  let href = raw;
  let trail = '';
  while (/[.,;:!?]$/.test(href)) {
    trail = href.slice(-1) + trail;
    href = href.slice(0, -1);
  }
  for (const [open, close] of [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
  ]) {
    while (href.endsWith(close)) {
      const opens = href.split(open).length - 1;
      const closes = href.split(close).length - 1;
      if (closes <= opens) break;
      trail = close + trail;
      href = href.slice(0, -1);
    }
  }
  return { href, trail };
}
