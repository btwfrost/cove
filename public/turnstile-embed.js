'use strict';

// Runs inside the small covevoice.com frame that the desktop sign-in page
// shows. It posts a short-lived Turnstile token to that local page, which
// sends it to the main process. The parent checks the message origin.

(() => {
  const holder = document.getElementById('turnstile-widget');
  if (!holder) return;

  const siteKey = holder.dataset.sitekey || '';
  const send = (message) => {
    try {
      window.parent.postMessage(message, '*');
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
    if (widget && window.turnstile) {
      try {
        window.turnstile.reset(widget);
      } catch {
        /* the widget is already gone */
      }
    }
  });
})();
