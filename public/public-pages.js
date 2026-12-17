// Small browser helpers for the server-rendered public pages.
// The HTML is complete without this file; this adds donations, the contact
// form and live status updates when JavaScript is available.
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
    function describeEmail(state) {
      switch (state) {
        case 'inactive':
          return {
            value: 'Sender inactive',
            good: false,
            title: 'Email codes are not being sent',
            body: 'The Mailjet sender is inactive. A new account cannot verify its email until the sender is active.',
          };
        case 'failed':
          return {
            value: 'Last send failed',
            good: false,
            title: 'Email codes may not be sent',
            body: 'The last attempt to send an email failed. A new account may not get its code.',
          };
        case 'error':
          return {
            value: 'Check failed',
            good: false,
            title: 'Cannot check sign-in email',
            body: 'Cove could not confirm that sign-in email works. This can be a short network problem; if it stays red, contact the operator.',
          };
        case 'ok':
          return { value: 'Working', good: true, title: '', body: '' };
        case 'off':
          return { value: 'Not set up', good: true, title: '', body: '' };
        default:
          return { value: 'Checking…', good: true, title: '', body: '' };
      }
    }

    function formatUptime(seconds) {
      if (seconds < 60) return seconds + ' seconds';
      var minutes = Math.floor(seconds / 60);
      if (minutes < 60) return minutes + ' minutes';
      var hours = Math.floor(minutes / 60);
      if (hours < 24) return hours + ' hours';
      return Math.floor(hours / 24) + ' days';
    }

    function setService(id, value, tone) {
      var element = document.getElementById(id);
      if (!element) return;
      element.textContent = value;
      element.className = 'p-service-value' + (tone === 'good' ? ' good' : tone === 'bad' ? ' bad' : '');
    }

    function regionItem(server) {
      var label =
        server.state === 'up'
          ? server.here
            ? 'You are here'
            : 'Operational'
          : server.state === 'down'
            ? 'Outage'
            : 'Not checked';
      var color =
        server.state === 'up' ? '#57f287' : server.state === 'down' ? '#fa777c' : '#949ba4';
      var item = document.createElement('li');
      item.className = 'p-region';
      var top = document.createElement('div');
      top.className = 'p-region-top';
      var dot = document.createElement('span');
      dot.className = 'p-dot p-dot-' + String(server.state || 'unknown');
      dot.setAttribute('aria-hidden', 'true');
      var name = document.createElement('span');
      name.className = 'p-region-name';
      name.textContent = server.name || server.code || '';
      var state = document.createElement('span');
      state.className = 'p-region-state';
      state.style.color = color;
      state.textContent = label;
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

    var poll = async function () {
      try {
        var response = await fetch('/api/status', { credentials: 'same-origin' });
        if (!response.ok) throw new Error('status failed');
        var status = await response.json();
        var email = describeEmail(status.email && status.email.state);
        var regionsDown = status.servers.filter(function (server) {
          return server.state === 'down';
        }).length;
        var regionsMissing = Math.max(0, status.totalServers - status.checkedServers);
        var regionsBad = regionsDown > 0 || regionsMissing > 0;
        var state =
          !status.ok || status.database === 'down' || !email.good
            ? 'down'
            : regionsBad
              ? 'partial'
              : 'up';
        var title =
          state === 'up'
            ? 'All systems operational'
            : state === 'down'
              ? 'Some systems need attention'
              : regionsDown > 0
                ? 'A region needs attention'
                : regionsMissing + ' region' + (regionsMissing === 1 ? '' : 's') + ' not checked';
        statusCard.className = 'p-status-card p-' + state;
        var icon = document.getElementById('status-icon');
        if (icon) icon.textContent = state === 'up' ? '✓' : '!';
        var titleElement = document.getElementById('status-title');
        if (titleElement) titleElement.textContent = title;
        var detail = document.getElementById('status-detail');
        if (detail) {
          detail.textContent =
            'Version ' +
            status.version +
            ' · checked ' +
            new Date(status.checkedAt).toLocaleTimeString() +
            (regionsBad ? ' · ' + status.checkedServers + '/' + status.totalServers + ' regions checked' : '');
        }
        var panel = document.getElementById('status-regions-panel');
        if (panel) panel.hidden = !status.servers || !status.servers.length;
        var regionList = document.getElementById('status-regions');
        if (regionList) {
          regionList.replaceChildren.apply(regionList, status.servers.map(regionItem));
        }
        var regionSummary = document.getElementById('status-region-summary');
        if (regionSummary) {
          regionSummary.textContent =
            (status.regionName
              ? 'The nearest machine answers you; this one was ' + status.regionName + '.'
              : 'The nearest machine answers each visitor.') +
            ' Checked ' +
            status.checkedServers +
            ' of ' +
            status.totalServers +
            ' places.';
        }
        setService('svc-app', 'Operational', 'good');
        setService(
          'svc-db',
          status.database === 'up' ? 'Operational' : 'Outage',
          status.database === 'up' ? 'good' : 'bad',
        );
        setService('svc-users', status.data ? String(status.data.users) : '—', 'plain');
        setService('svc-guilds', status.data ? String(status.data.guilds) : '—', 'plain');
        setService('svc-messages', status.data ? String(status.data.messages) : '—', 'plain');
        setService('svc-connections', String(status.socket.connections), 'plain');
        setService('svc-voice', String(status.voiceRooms), 'plain');
        setService('svc-email', email.value, email.good ? 'good' : 'bad');
        var counts = document.getElementById('status-counts');
        if (counts) {
          counts.hidden = !status.countsAt;
          counts.textContent = status.countsAt
            ? 'Counts last updated ' + new Date(status.countsAt).toLocaleString() + '.'
            : '';
        }
        var alert = document.getElementById('status-email-alert');
        if (alert) {
          alert.hidden = email.good;
          alert.textContent = '';
          if (!email.good) {
            var strong = document.createElement('strong');
            strong.textContent = email.title;
            var span = document.createElement('span');
            span.textContent =
              email.body +
              (status.email && status.email.lastSend
                ? ' Last try: ' + new Date(status.email.lastSend.at).toLocaleString() + '.'
                : '');
            alert.appendChild(strong);
            alert.appendChild(document.createTextNode(' '));
            alert.appendChild(span);
          }
        }
        var uptime = document.getElementById('status-uptime');
        if (uptime) {
          uptime.textContent =
            'The app has been running for ' +
            formatUptime(status.uptimeSeconds) +
            '. If something looks wrong, send a private message from the contact page.';
        }
      } catch {
        statusCard.className = 'p-status-card';
        var failIcon = document.getElementById('status-icon');
        if (failIcon) failIcon.textContent = '!';
        var failTitle = document.getElementById('status-title');
        if (failTitle) failTitle.textContent = 'Cannot reach the status API';
        var failDetail = document.getElementById('status-detail');
        if (failDetail) failDetail.textContent = 'Trying again in a minute.';
        setService('svc-app', 'Unreachable', 'bad');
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
