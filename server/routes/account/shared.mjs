// The first build with the Turnstile sign-in and the current updater. Older
// desktop builds cannot finish a login, so they get a clear update message
// instead of a misleading "wrong password".
export const DESKTOP_MINIMUM = '1.0.11';

export function desktopVersionOf(request) {
  const match = /CoveDesktop\/(\d+(?:\.\d+){1,3})/.exec(String(request.headers['user-agent'] ?? ''));
  return match ? match[1] : null;
}

export function versionOlder(given, minimum) {
  const left = given.split('.').map(Number);
  const right = minimum.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}
