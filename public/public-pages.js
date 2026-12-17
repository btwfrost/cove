// Small browser helpers for the server-rendered public pages.
// The HTML is complete without this file; this adds donations, the contact
// form and live status updates when JavaScript is available.
import {
  countsText,
  emailAlertBody,
  regionSummaryText,
  regionView,
  serviceRows,
  statusSummary,
  uptimeSentence,
} from '/shared/statusView.js';

(function () {
  'use strict';

  function setNotice(element, text, error) {
    if (!element) return;
    element.hidden = !text;
    element.textContent = text || '';
    element.classList.toggle('p-notice-error', Boolean(error));
  }

  async function readJson(response) {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  // Old donation links could point at /support#donate. Send them on.
  if (window.location.pathname === '/support' && window.location.hash === '#donate') {
    window.location.replace('/donate');
    return;
  }

  // ---------------------------------------------------------------- donate
  var donateNotice = document.getElementById('donate-notice');
  var giftButtons = Array.prototype.slice.call(document.querySelectorAll('.p-gift[data-amount]'));
  if (giftButtons.length) {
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
          setNotice(donateNotice, error instanceof Error ? error.message : 'Could not start the donation.', true);
          giftButtons.forEach(function (item) {
            item.disabled = false;
          });
        }
      });
    });
  }

  // --------------------------------------------------------------- contact
  var contactForm = document.getElementById('contact-form');
  if (contactForm) {
    var messageBox = document.getElementById('contact-message');
    var counter = document.getElementById('contact-count');
    var sendButton = document.getElementById('contact-send');
    var contactStatus = document.getElementById('contact-status');
    var topicButtons = Array.prototype.slice.call(contactForm.querySelectorAll('.p-topic'));
    var topic = 'privacy';

    topicButtons.forEach(function (button) {
      button.addEventListener('click', function () {
        topic = button.dataset.topic || 'privacy';
        topicButtons.forEach(function (item) {
          item.setAttribute('aria-pressed', String(item === button));
        });
      });
    });

    function updateContact() {
      var length = messageBox.value.length;
      if (counter) counter.textContent = length + ' / 4000';
      if (sendButton) sendButton.disabled = messageBox.value.trim().length < 10;
    }
    messageBox.addEventListener('input', updateContact);
    updateContact();

    contactForm.addEventListener('submit', async function (event) {
      event.preventDefault();
      if (sendButton.disabled) return;
      sendButton.disabled = true;
      sendButton.textContent = 'Sending…';
      setNotice(contactStatus, '', false);
      try {
        var response = await fetch('/api/contact', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ topic: topic, message: messageBox.value.trim() }),
        });
        var data = await readJson(response);
        if (!response.ok) {
          throw new Error(
            response.status === 401
              ? 'Sign in first, then send the message.'
              : (data && data.error) || 'Could not send the message.',
          );
        }
        setNotice(
          contactStatus,
          'Message sent. The operator reads it and answers when there is something to say. Data requests are handled within 30 days, as the privacy notice says.',
          false,
        );
        messageBox.value = '';
      } catch (error) {
        setNotice(contactStatus, error instanceof Error ? error.message : 'Could not send the message.', true);
      }
      sendButton.textContent = 'Send privately';
      updateContact();
    });
  }

  // ---------------------------------------------------------------- status
  var statusCard = document.getElementById('status-card');
  if (statusCard) {
    function setService(id, value, tone) {
      var element = document.getElementById(id);
      if (!element) return;
      element.textContent = value;
      element.className = 'p-service-value' + (tone === 'good' ? ' good' : tone === 'bad' ? ' bad' : '');
    }

    function regionItem(server) {
      var view = regionView(server);
      var item = document.createElement('li');
      item.className = 'p-region';
      var top = document.createElement('div');
      top.className = 'p-region-top';
      var dot = document.createElement('span');
      dot.className = 'p-dot';
      dot.style.background = view.dot;
      dot.setAttribute('aria-hidden', 'true');
      var name = document.createElement('span');
      name.className = 'p-region-name';
      name.textContent = server.name || server.code || '';
      var state = document.createElement('span');
      state.className = 'p-region-state';
      state.style.color = view.color;
      state.textContent = view.label;
      top.appendChild(dot);
      top.appendChild(name);
      top.appendChild(state);
      var meta = document.createElement('p');
      meta.className = 'p-region-meta';
      meta.textContent =
        (server.blurb || 'A machine near you') +
        ' · ' +
        (server.code || '') +
        (server.rttMs !== null && server.rttMs !== undefined && !server.here
          ? ' · ' + server.rttMs + ' ms'
          : '');
      item.appendChild(top);
      item.appendChild(meta);
      return item;
    }

    function renderStatus(status, failed) {
      var summary = statusSummary(status, failed);
      var email = summary.email;
      statusCard.className = 'p-status-card p-' + summary.state;
      var icon = document.getElementById('status-icon');
      if (icon) icon.textContent = summary.state === 'up' ? '✓' : '!';
      var titleElement = document.getElementById('status-title');
      if (titleElement) titleElement.textContent = summary.title;
      var detail = document.getElementById('status-detail');
      if (detail) detail.textContent = summary.detail;

      if (status) {
        var panel = document.getElementById('status-regions-panel');
        if (panel) panel.hidden = !status.servers || !status.servers.length;
        var regionList = document.getElementById('status-regions');
        if (regionList) {
          regionList.replaceChildren.apply(regionList, status.servers.map(regionItem));
        }
        var regionSummary = document.getElementById('status-region-summary');
        if (regionSummary) regionSummary.textContent = regionSummaryText(status);
      }

      serviceRows(status, failed).forEach(function (row) {
        setService(row.id, row.value, row.tone);
      });

      if (status) {
        var counts = document.getElementById('status-counts');
        var countsLabel = countsText(status.countsAt);
        if (counts) {
          counts.hidden = !countsLabel;
          counts.textContent = countsLabel;
        }
        var alert = document.getElementById('status-email-alert');
        if (alert) {
          alert.hidden = email.good;
          alert.textContent = '';
          if (!email.good) {
            var strong = document.createElement('strong');
            strong.textContent = email.title;
            var span = document.createElement('span');
            span.textContent = emailAlertBody(status, email);
            alert.appendChild(strong);
            alert.appendChild(document.createTextNode(' '));
            alert.appendChild(span);
          }
        }
        var uptime = document.getElementById('status-uptime');
        if (uptime) {
          uptime.textContent =
            uptimeSentence(status) +
            ' If something looks wrong, send a private message from the contact page.';
        }
      }
    }

    var lastStatus = null;
    var statusData = document.getElementById('status-data');
    if (statusData) {
      try {
        lastStatus = JSON.parse(statusData.dataset.status || 'null');
      } catch {
        lastStatus = null;
      }
    }
    var poll = async function () {
      try {
        var response = await fetch('/api/status', { credentials: 'same-origin' });
        if (!response.ok) throw new Error('status failed');
        lastStatus = await response.json();
        renderStatus(lastStatus, false);
      } catch {
        // Keep the last snapshot visible, with the unreachable warning on top.
        renderStatus(lastStatus, true);
      }
    };

    if (statusCard.classList.contains('p-loading') || statusCard.classList.contains('p-unknown')) {
      void poll();
    }
    window.setInterval(function () {
      void poll();
    }, 60000);
  }
})();
