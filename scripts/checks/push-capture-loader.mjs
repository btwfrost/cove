// Test-only ESM loader for the closed-app alert check. It sends the server's
// `web-push` import to a capture module that still calls the real library for
// encryption and VAPID signing, but records the request instead of sending it.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'web-push') {
    return {
      url: new URL('./push-capture-mock.mjs', import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
