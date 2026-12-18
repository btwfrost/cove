// Status page helper: refresh health, service rows and regions every minute.
import {
  countsText,
  emailAlertBody,
  peerView,
  regionSummaryText,
  regionView,
  serviceRows,
  statusSummary,
  uptimeSentence,
} from '/shared/statusView.js';

(function () {
  'use strict';

  var statusCard = document.getElementById('status-card');
  if (!statusCard) return;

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

    var peer = peerView(status, failed);
    var peerSummary = document.getElementById('status-peer-summary');
    if (peerSummary) peerSummary.textContent = peer.summary;
    var peerBadge = document.getElementById('status-peer-badge');
    if (peerBadge) {
      peerBadge.textContent = peer.label;
      peerBadge.className =
        'p-peer-badge' + (peer.tone === 'good' ? ' good' : peer.tone === 'bad' ? ' bad' : '');
    }
    peer.rows.forEach(function (row) {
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
          uptimeSentence(status) + ' If something looks wrong, send a private message from the ';
        var link = document.createElement('a');
        link.href = '/contact';
        link.textContent = 'contact page';
        uptime.appendChild(link);
        uptime.appendChild(document.createTextNode('.'));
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
})();
