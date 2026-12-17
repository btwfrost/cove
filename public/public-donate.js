// Donate page helper: confirm a return from Stripe and start a one-time gift.
import { readJson, setNotice } from './public-shared.js';

(function () {
  'use strict';

  var donateNotice = document.getElementById('donate-notice');
  var giftButtons = Array.prototype.slice.call(document.querySelectorAll('.p-gift[data-amount]'));
  if (!giftButtons.length) return;

  var params = new URLSearchParams(window.location.search);
  var sessionId = params.get('session_id');
  if (params.get('donation') === 'thanks' && sessionId) {
    fetch('/api/billing/donation/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ sessionId: sessionId }),
    })
      .then(function (response) {
        if (!response.ok) throw new Error('Could not confirm the donation yet.');
        params.delete('session_id');
        var rest = params.toString();
        window.history.replaceState({}, '', '/donate' + (rest ? '?' + rest : ''));
      })
      .catch(function () {});
  }

  function safePaymentUrl(raw) {
    var url;
    try {
      url = new URL(String(raw || ''));
    } catch {
      throw new Error('The payment link was not valid.');
    }
    var host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || (host !== 'stripe.com' && !host.endsWith('.stripe.com'))) {
      throw new Error('The payment link was not safe.');
    }
    return url.toString();
  }

  giftButtons.forEach(function (button) {
    button.addEventListener('click', async function () {
      var amountCents = Number(button.dataset.amount);
      if (!Number.isInteger(amountCents) || amountCents < 100) return;
      giftButtons.forEach(function (item) {
        item.disabled = true;
      });
      setNotice(donateNotice, '', false);
      try {
        var response = await fetch('/api/billing/donate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ amountCents: amountCents }),
        });
        var data = await readJson(response);
        if (!response.ok) throw new Error((data && data.error) || 'Could not start the donation.');
        window.location.assign(safePaymentUrl(data && data.url));
      } catch (error) {
        setNotice(
          donateNotice,
          error instanceof Error ? error.message : 'Could not start the donation.',
          true,
        );
        giftButtons.forEach(function (item) {
          item.disabled = false;
        });
      }
    });
  });
})();
