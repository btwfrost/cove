'use strict';

// Runs inside the small covevoice.com frame that the desktop sign-in page
// shows. It posts a short-lived Turnstile token to that local page, which
// sends it to the main process. The parent checks the message origin.

(() => {
  const holder = document.getElementById('turnstile-widget');
  if (!holder) return;

  const siteKey = holder.dataset.sitekey || '';
  // A web parent gets its exact origin. The desktop sign-in page is a local
  // file, whose opaque origin can only be reached with "*"; its CSP already
  // limits who may frame this page.
  let targetOrigin = '*';
  try {
    if (document.referrer) {
      const ref = new URL(document.referrer);
      if (ref.protocol === 'https:' || ref.protocol === 'http:') targetOrigin = ref.origin;
    }
  } catch {
    targetOrigin = '*';
  }
  const send = (message) => {
    try {
      window.parent.postMessage(message, targetOrigin);
    } catch {
      /* the parent window is gone */
    }
  };

  send({ type: 'cove:turnstile-config', enabled: Boolean(siteKey) });
  if (!siteKey) return;

  let widget = null;
  let tries = 0;

  function failed() {
    send({ type: 'cove:turnstile-error' });
  }

  function start() {
    if (!window.turnstile) {
      tries += 1;
      if (tries < 100) setTimeout(start, 100);
      else failed();
      return;
    }
    try {
      widget = window.turnstile.render(holder, {
        sitekey: siteKey,
        theme: 'dark',
        callback: (token) => send({ type: 'cove:turnstile', token }),
        'expired-callback': () => send({ type: 'cove:turnstile', token: '' }),
        'error-callback': failed,
      });
    } catch {
      failed();
    }
  }

  start();

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    if (event.data?.type !== 'cove:turnstile-reset') return;
    // The embedded page allows only this origin and local file pages as
    // ancestors. A local file parent may send an opaque "null" origin with
    // no referrer, so accept that case too.
    const localParent = !document.referrer || String(document.referrer).startsWith('file:');
    if (event.origin !== window.location.origin && !(localParent && event.origin === 'null')) {
      return;
    }
    if (widget && window.turnstile) {
      try {
        window.turnstile.reset(widget);
      } catch {
        /* the widget is already gone */
      }
    }
  });
})();
