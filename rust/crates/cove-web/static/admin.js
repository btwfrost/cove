// Operator inbox for the Rust web client. All text from the API is written
// with textContent; destructive actions ask for confirmation first.
(function () {
  'use strict';

  function $(selector, root) {
    return (root || document).querySelector(selector);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    if (node) node.textContent = '';
  }

  function formatDate(value) {
    var number = Number(value);
    if (!isFinite(number) || number <= 0) return '';
    if (number < 1e12) number *= 1000;
    try {
      return new Date(number).toLocaleString();
    } catch (error) {
      return '';
    }
  }

  async function api(path, options) {
    options = options || {};
    var headers = {};
    if (options.headers) {
      Object.keys(options.headers).forEach(function (key) {
        headers[key] = options.headers[key];
      });
    }
    var body = options.body;
    if (body !== undefined && body !== null && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    var response;
    try {
      response = await fetch(path, {
        method: options.method || 'GET',
        headers: headers,
        body: body,
        credentials: 'same-origin',
      });
    } catch (error) {
      var network = new Error('Could not reach the server.');
      network.status = 0;
      throw network;
    }
    var text = await response.text();
    var data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (error) {
        data = null;
      }
    }
    if (!response.ok) {
      var message = (data && (data.error || data.message)) || 'Request failed (' + response.status + ').';
      var failure = new Error(message);
      failure.status = response.status;
      failure.data = data;
      throw failure;
    }
    return data;
  }

  var state = {
    tab: 'reports',
    reports: null,
    reportsError: '',
    notes: null,
    notesError: '',
    directory: null,
    directoryError: '',
    users: null,
    usersError: '',
    usersQuery: '',
    servers: null,
    serversError: '',
    serversQuery: '',
    serverOpenId: null,
    serverReason: '',
    audit: null,
    auditError: '',
    numbers: null,
    numbersError: '',
    reportDrafts: {},
    reportBusy: '',
    noteBusy: '',
    userOpenId: null,
    suspendReason: '',
    suspendHours: '168',
    userBusy: '',
    directoryBusy: '',
    serverBusy: '',
    loading: {},
    alert: { kind: '', message: '' },
  };

  var ACTION_LABEL = {
    suspend_user: 'Suspended account',
    unsuspend_user: 'Cleared suspension',
    delete_message: 'Deleted channel message',
    delete_dm_message: 'Deleted direct message',
    delete_server: 'Took down server',
    directory_remove: 'Removed server from public list',
    directory_restore: 'Restored server listing',
    report_update: 'Updated report',
    contact_update: 'Updated private message',
  };

  var METRICS = [
    ['visit', 'Visits'],
    ['signup', 'Signups'],
    ['active', 'Active'],
    ['join', 'Joins'],
    ['first_message', 'First msg'],
    ['invite', 'Invites'],
  ];

  function showAlert(kind, message) {
    state.alert = { kind: kind || 'notice', message: message || '' };
    var node = $('[data-admin-alert]');
    if (!node) return;
    node.hidden = !message;
    node.className = 'auth-alert ' + (kind === 'error' ? 'error' : 'notice');
    node.textContent = message || '';
  }

  function showForbidden(message) {
    var denied = $('[data-admin-denied]');
    var content = $('[data-admin-content]');
    if (denied) {
      denied.hidden = false;
      var detail = $('[data-admin-denied-detail]', denied);
      if (detail && message) detail.textContent = message;
    }
    if (content) content.hidden = true;
  }

  function handleError(error, fallback) {
    if (error && error.status === 401) {
      window.location.href = '/login?next=' + encodeURIComponent('/admin');
      return true;
    }
    if (error && error.status === 403) {
      showForbidden(error.message || 'This page is for the operator.');
      return true;
    }
    showAlert('error', (error && error.message) || fallback);
    return false;
  }

  function renderTabs() {
    var buttons = document.querySelectorAll('[data-admin-tab]');
    Array.prototype.forEach.call(buttons, function (button) {
      var active = button.getAttribute('data-admin-tab') === state.tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    var openReports = Array.isArray(state.reports)
      ? state.reports.filter(function (one) {
          return !one.handled;
        }).length
      : 0;
    var openNotes = Array.isArray(state.notes)
      ? state.notes.filter(function (one) {
          return !one.handled;
        }).length
      : 0;
    var reportBadge = $('[data-admin-count="reports"]');
    if (reportBadge) {
      reportBadge.textContent = openReports ? String(openReports) : '';
      reportBadge.hidden = openReports === 0;
    }
    var contactBadge = $('[data-admin-count="contact"]');
    if (contactBadge) {
      contactBadge.textContent = openNotes ? String(openNotes) : '';
      contactBadge.hidden = openNotes === 0;
    }
  }

  function renderPanel() {
    var panels = document.querySelectorAll('[data-admin-panel]');
    Array.prototype.forEach.call(panels, function (panel) {
      panel.hidden = panel.getAttribute('data-admin-panel') !== state.tab;
    });
    if (state.tab === 'reports') renderReports();
    else if (state.tab === 'contact') renderContact();
    else if (state.tab === 'servers') renderServers();
    else if (state.tab === 'people') renderPeople();
    else if (state.tab === 'audit') renderAudit();
    else if (state.tab === 'numbers') renderNumbers();
  }

  function messageBlock(text) {
    var node = el('p', 'admin-quote');
    node.textContent = text || '';
    return node;
  }

  /* ---------------------------------------------------------------- reports */

  function renderReports() {
    var panel = $('[data-admin-panel="reports"]');
    if (!panel) return;
    clear(panel);
    if (state.reportsError) {
      panel.appendChild(el('p', 'admin-empty admin-error', state.reportsError));
      return;
    }
    if (state.reports === null) {
      panel.appendChild(el('p', 'admin-empty', 'Loading reports…'));
      return;
    }
    if (!state.reports.length) {
      panel.appendChild(el('p', 'admin-empty', 'No reports yet.'));
      return;
    }
    state.reports.forEach(function (report) {
      var card = el('article', 'admin-card' + (report.handled ? ' admin-card-handled' : ''));
      var meta = el('div', 'admin-meta');
      meta.appendChild(el('span', 'admin-badge danger', report.reason || 'report'));
      meta.appendChild(el('span', '', formatDate(report.createdAt)));
      if (report.guildName) meta.appendChild(el('span', '', 'in ' + report.guildName));
      if (report.dmName) meta.appendChild(el('span', '', 'in ' + report.dmName));
      card.appendChild(meta);

      var people = el('p', 'admin-line');
      var reporter = report.reporter || {};
      people.appendChild(el('strong', '', reporter.displayName || 'Unknown'));
      people.appendChild(document.createTextNode(' @' + (reporter.username || '')));
      if (report.target) {
        people.appendChild(document.createTextNode(' reported '));
        var target = el('strong', '', report.target.displayName || '');
        people.appendChild(target);
        people.appendChild(document.createTextNode(' @' + (report.target.username || '')));
      } else if (report.dmName) {
        people.appendChild(document.createTextNode(' reported this group'));
      }
      card.appendChild(people);

      if (report.note) card.appendChild(messageBlock(report.note));

      var context = report.context;
      if (context && typeof context === 'object') {
        var box = el('div', 'admin-context');
        var title = context.message ? 'Reported message' : 'Conversation at report time';
        if (context.channelName) title += ' · #' + context.channelName;
        if (context.guildName) title += ' · ' + context.guildName;
        box.appendChild(el('div', 'admin-context-title', title));
        if (context.message && typeof context.message === 'object') {
          var line = el('p', 'admin-quote');
          var author = el('strong', '', (context.message.author || 'Unknown') + ': ');
          line.appendChild(author);
          line.appendChild(document.createTextNode(context.message.content || ''));
          box.appendChild(line);
        }
        if (Array.isArray(context.nearby) && context.nearby.length) {
          box.appendChild(el('div', 'admin-context-title', 'Nearby'));
          context.nearby.forEach(function (nearby) {
            var row = el('p', 'admin-nearby');
            var who = el('strong', '', (nearby.author || 'Unknown') + ': ');
            row.appendChild(who);
            row.appendChild(document.createTextNode(nearby.content || ''));
            box.appendChild(row);
          });
        }
        if (Array.isArray(context.members) && context.members.length) {
          box.appendChild(el('p', 'admin-nearby', 'Members: ' + context.members.join(', ')));
        }
        card.appendChild(box);
      }

      var actions = el('div', 'admin-actions');
      var toggle = el('button', 'button ghost small', report.handled ? 'Mark as new' : 'Mark handled');
      toggle.type = 'button';
      toggle.disabled = state.reportBusy === 'toggle:' + report.id;
      toggle.addEventListener('click', function () {
        toggleReport(report);
      });
      actions.appendChild(toggle);

      if (report.messageExists || report.dmMessageExists) {
        var removeButton = el(
          'button',
          'button danger small',
          state.reportBusy === 'delete:' + report.id ? 'Deleting…' : 'Delete message',
        );
        removeButton.type = 'button';
        removeButton.disabled = state.reportBusy === 'delete:' + report.id;
        removeButton.addEventListener('click', function () {
          deleteReportedMessage(report);
        });
        actions.appendChild(removeButton);
      } else if (report.messageId || report.dmMessageId) {
        actions.appendChild(el('span', 'admin-muted', 'Message removed'));
      }
      card.appendChild(actions);

      var noteLabel = el('label', 'admin-label', 'Private operator note');
      var noteId = 'report-note-' + report.id;
      noteLabel.setAttribute('for', noteId);
      card.appendChild(noteLabel);
      var textarea = el('textarea', 'admin-textarea');
      textarea.id = noteId;
      textarea.rows = 2;
      textarea.maxLength = 1000;
      textarea.placeholder = 'Only operators can see this note.';
      textarea.value =
        Object.prototype.hasOwnProperty.call(state.reportDrafts, report.id)
          ? state.reportDrafts[report.id]
          : report.operatorNote || '';
      textarea.addEventListener('input', function () {
        state.reportDrafts[report.id] = textarea.value;
      });
      card.appendChild(textarea);
      var saveNote = el(
        'button',
        'button ghost small',
        state.reportBusy === 'note:' + report.id ? 'Saving…' : 'Save note',
      );
      saveNote.type = 'button';
      saveNote.disabled = state.reportBusy === 'note:' + report.id;
      saveNote.addEventListener('click', function () {
        saveReportNote(report);
      });
      card.appendChild(saveNote);
      panel.appendChild(card);
    });
  }

  async function toggleReport(report) {
    if (state.reportBusy) return;
    state.reportBusy = 'toggle:' + report.id;
    try {
      var result = await api('/api/reports/' + encodeURIComponent(report.id), {
        method: 'PATCH',
        body: { handled: !report.handled },
      });
      report.handled = result && typeof result.handled === 'boolean' ? result.handled : !report.handled;
      if (result && Object.prototype.hasOwnProperty.call(result, 'operatorNote')) {
        report.operatorNote = result.operatorNote;
      }
      showAlert('notice', report.handled ? 'Report marked handled.' : 'Report marked as new.');
    } catch (error) {
      handleError(error, 'Could not update that report.');
    } finally {
      state.reportBusy = '';
      renderTabs();
      if (state.tab === 'reports') renderReports();
    }
  }

  async function saveReportNote(report) {
    if (state.reportBusy) return;
    state.reportBusy = 'note:' + report.id;
    var value =
      Object.prototype.hasOwnProperty.call(state.reportDrafts, report.id)
        ? state.reportDrafts[report.id]
        : report.operatorNote || '';
    try {
      var result = await api('/api/reports/' + encodeURIComponent(report.id), {
        method: 'PATCH',
        body: { handled: report.handled, operatorNote: value },
      });
      report.operatorNote =
        result && Object.prototype.hasOwnProperty.call(result, 'operatorNote')
          ? result.operatorNote
          : value;
      delete state.reportDrafts[report.id];
      showAlert('notice', 'Private note saved.');
    } catch (error) {
      handleError(error, 'Could not save the note.');
    } finally {
      state.reportBusy = '';
      if (state.tab === 'reports') renderReports();
    }
  }

  async function deleteReportedMessage(report) {
    if (state.reportBusy) return;
    var kind = report.dmMessageId ? 'dm' : 'channel';
    var messageId = report.dmMessageId || report.messageId;
    if (!messageId) return;
    if (!window.confirm('Delete the reported message for everyone?')) return;
    state.reportBusy = 'delete:' + report.id;
    try {
      await api(
        '/api/admin/' + (kind === 'dm' ? 'dm-messages' : 'messages') + '/' + encodeURIComponent(messageId) + '/delete',
        { method: 'POST', body: { reason: 'Removed from operator report' } },
      );
      if (kind === 'dm') report.dmMessageExists = false;
      else report.messageExists = false;
      showAlert('notice', 'The reported message was deleted for everyone.');
    } catch (error) {
      handleError(error, 'Could not delete that message.');
    } finally {
      state.reportBusy = '';
      if (state.tab === 'reports') renderReports();
    }
  }

  /* ---------------------------------------------------------------- contact */

  function renderContact() {
    var panel = $('[data-admin-panel="contact"]');
    if (!panel) return;
    clear(panel);
    if (state.notesError) {
      panel.appendChild(el('p', 'admin-empty admin-error', state.notesError));
      return;
    }
    if (state.notes === null) {
      panel.appendChild(el('p', 'admin-empty', 'Loading messages…'));
      return;
    }
    if (!state.notes.length) {
      panel.appendChild(el('p', 'admin-empty', 'No private messages yet.'));
      return;
    }
    state.notes.forEach(function (note) {
      var card = el('article', 'admin-card' + (note.handled ? ' admin-card-handled' : ''));
      var meta = el('div', 'admin-meta');
      meta.appendChild(el('span', 'admin-badge', note.topic || 'message'));
      meta.appendChild(el('span', '', formatDate(note.createdAt)));
      card.appendChild(meta);
      var user = note.user || {};
      var who = el('p', 'admin-line');
      who.appendChild(el('strong', '', user.displayName || 'Unknown'));
      who.appendChild(document.createTextNode(' @' + (user.username || '')));
      card.appendChild(who);
      card.appendChild(messageBlock(note.message));
      var button = el(
        'button',
        'button ghost small',
        state.noteBusy === note.id ? 'Saving…' : note.handled ? 'Mark as new' : 'Mark handled',
      );
      button.type = 'button';
      button.disabled = state.noteBusy === note.id;
      button.addEventListener('click', function () {
        toggleNote(note);
      });
      card.appendChild(button);
      panel.appendChild(card);
    });
  }

  async function toggleNote(note) {
    if (state.noteBusy) return;
    state.noteBusy = note.id;
    try {
      var result = await api('/api/contact/' + encodeURIComponent(note.id), {
        method: 'PATCH',
        body: { handled: !note.handled },
      });
      note.handled = result && typeof result.handled === 'boolean' ? result.handled : !note.handled;
      showAlert('notice', note.handled ? 'Message marked handled.' : 'Message marked as new.');
    } catch (error) {
      handleError(error, 'Could not update that message.');
    } finally {
      state.noteBusy = '';
      renderTabs();
      if (state.tab === 'contact') renderContact();
    }
  }

  /* ---------------------------------------------------------------- servers */

  function renderServers() {
    var panel = $('[data-admin-panel="servers"]');
    if (!panel) return;
    clear(panel);

    var directoryTitle = el('h2', 'admin-section-title', 'Public directory');
    panel.appendChild(directoryTitle);
    panel.appendChild(
      el(
        'p',
        'admin-help',
        'Any server on the public list can be removed here, even when you do not own it. A removal holds until you restore it: the owner cannot list the server again in the meantime.',
      ),
    );
    if (state.directoryError) {
      panel.appendChild(el('p', 'admin-empty admin-error', state.directoryError));
    } else if (state.directory === null) {
      panel.appendChild(el('p', 'admin-empty', 'Loading public servers…'));
    } else if (!state.directory.length) {
      panel.appendChild(el('p', 'admin-empty', 'No server is on the public list, and none is blocked.'));
    } else {
      state.directory.forEach(function (server) {
        var card = el('article', 'admin-card');
        var row = el('div', 'admin-row');
        var info = el('div', 'admin-grow');
        var name = el('p', 'admin-line');
        name.appendChild(el('strong', '', server.name || 'Server'));
        if (server.blocked) name.appendChild(el('span', 'admin-badge warn', 'Blocked'));
        info.appendChild(name);
        var owner = server.owner || {};
        info.appendChild(
          el(
            'p',
            'admin-muted',
            'by ' + (owner.displayName || 'Unknown') + ' @' + (owner.username || '') + ' · ' +
              (server.memberCount || 0) + (server.memberCount === 1 ? ' member' : ' members'),
          ),
        );
        if (server.blurb) info.appendChild(messageBlock(server.blurb));
        row.appendChild(info);
        if (server.blocked) {
          var restore = el(
            'button',
            'button secondary small',
            state.directoryBusy === server.id ? 'Restoring…' : 'Allow to list again',
          );
          restore.type = 'button';
          restore.disabled = Boolean(state.directoryBusy);
          restore.addEventListener('click', function () {
            restoreDirectory(server);
          });
          row.appendChild(restore);
        } else {
          var remove = el(
            'button',
            'button danger small',
            state.directoryBusy === server.id ? 'Removing…' : 'Remove from list',
          );
          remove.type = 'button';
          remove.disabled = Boolean(state.directoryBusy);
          remove.addEventListener('click', function () {
            removeDirectory(server);
          });
          row.appendChild(remove);
        }
        card.appendChild(row);
        panel.appendChild(card);
      });
    }

    panel.appendChild(el('h2', 'admin-section-title', 'Find any server to take down'));
    var form = el('form', 'admin-search');
    var searchLabel = el('label', 'admin-label', 'Server name or owner');
    searchLabel.setAttribute('for', 'operator-server-search');
    form.appendChild(searchLabel);
    var searchRow = el('div', 'admin-search-row');
    var input = el('input', 'admin-input');
    input.id = 'operator-server-search';
    input.type = 'search';
    input.placeholder = 'Server name or owner';
    input.value = state.serversQuery;
    input.addEventListener('input', function () {
      state.serversQuery = input.value;
    });
    searchRow.appendChild(input);
    var searchButton = el('button', 'button secondary small', state.loading.servers ? 'Searching…' : 'Search servers');
    searchButton.type = 'submit';
    searchButton.disabled = Boolean(state.loading.servers);
    searchRow.appendChild(searchButton);
    form.appendChild(searchRow);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      searchServers(state.serversQuery);
    });
    panel.appendChild(form);
    panel.appendChild(
      el(
        'p',
        'admin-muted',
        'Taking down a server deletes it for every member. Servers owned by the operator account are protected.',
      ),
    );

    if (state.serversError) {
      panel.appendChild(el('p', 'admin-empty admin-error', state.serversError));
      return;
    }
    if (state.servers === null) return;
    if (!state.servers.length) {
      panel.appendChild(el('p', 'admin-empty', 'No server matches that search.'));
      return;
    }
    state.servers.forEach(function (server) {
      var card = el('article', 'admin-card admin-card-danger');
      var row = el('div', 'admin-row');
      var info = el('div', 'admin-grow');
      var name = el('p', 'admin-line');
      name.appendChild(el('strong', '', server.name || 'Server'));
      if (!server.removable) name.appendChild(el('span', 'admin-badge', 'Operator server'));
      else if (server.listed) name.appendChild(el('span', 'admin-badge', 'Public'));
      info.appendChild(name);
      var owner = server.owner || {};
      info.appendChild(
        el(
          'p',
          'admin-muted',
          'by ' + (owner.displayName || 'Unknown') + ' @' + (owner.username || '') + ' · ' +
            (server.memberCount || 0) + (server.memberCount === 1 ? ' member' : ' members'),
        ),
      );
      row.appendChild(info);
      if (server.removable) {
        var open = state.serverOpenId === server.id;
        var openButton = el('button', 'button danger small', open ? 'Cancel' : 'Take down server');
        openButton.type = 'button';
        openButton.disabled = state.serverBusy === server.id;
        openButton.addEventListener('click', function () {
          state.serverOpenId = open ? null : server.id;
          state.serverReason = '';
          renderServers();
        });
        row.appendChild(openButton);
      }
      card.appendChild(row);
      if (state.serverOpenId === server.id && server.removable) {
        var sub = el('div', 'admin-confirm-box');
        var reasonLabel = el('label', 'admin-label', 'Reason for taking down ' + (server.name || 'this server'));
        var reasonId = 'server-takedown-reason-' + server.id;
        reasonLabel.setAttribute('for', reasonId);
        sub.appendChild(reasonLabel);
        var reason = el('input', 'admin-input');
        reason.id = reasonId;
        reason.type = 'text';
        reason.maxLength = 500;
        reason.placeholder = 'Saved in the operator audit log.';
        reason.value = state.serverReason;
        reason.addEventListener('input', function () {
          state.serverReason = reason.value;
          confirmButton.disabled = state.serverBusy === server.id || reason.value.trim().length < 3;
        });
        sub.appendChild(reason);
        var buttons = el('div', 'admin-actions');
        var confirmButton = el(
          'button',
          'button danger small',
          state.serverBusy === server.id ? 'Taking down…' : 'Confirm takedown',
        );
        confirmButton.type = 'button';
        confirmButton.disabled = state.serverBusy === server.id || state.serverReason.trim().length < 3;
        confirmButton.addEventListener('click', function () {
          takeDownServer(server);
        });
        buttons.appendChild(confirmButton);
        sub.appendChild(buttons);
        card.appendChild(sub);
      }
      panel.appendChild(card);
    });
  }

  async function removeDirectory(server) {
    if (state.directoryBusy) return;
    state.directoryBusy = server.id;
    state.tab = 'servers';
    renderPanel();
    try {
      await api('/api/admin/directory/' + encodeURIComponent(server.id) + '/remove', { method: 'POST' });
      server.blocked = true;
      showAlert(
        'notice',
        'Removed ' + (server.name || 'the server') + ' from the public list. Its owner cannot list it again until you restore it.',
      );
    } catch (error) {
      handleError(error, 'Could not remove that server.');
    } finally {
      state.directoryBusy = '';
      if (state.tab === 'servers') renderServers();
    }
  }

  async function restoreDirectory(server) {
    if (state.directoryBusy) return;
    state.directoryBusy = server.id;
    renderServers();
    try {
      await api('/api/admin/directory/' + encodeURIComponent(server.id) + '/restore', { method: 'POST' });
      state.directory = (state.directory || []).filter(function (one) {
        return one.id !== server.id;
      });
      showAlert(
        'notice',
        (server.name || 'The server') + ' can be listed again. It stays off the list until its owner lists it.',
      );
    } catch (error) {
      handleError(error, 'Could not restore that server.');
    } finally {
      state.directoryBusy = '';
      if (state.tab === 'servers') renderServers();
    }
  }

  async function searchServers(query) {
    if (state.loading.servers) return;
    state.loading.servers = true;
    state.serversError = '';
    state.serverOpenId = null;
    state.serverReason = '';
    renderServers();
    try {
      var data = await api('/api/admin/servers?q=' + encodeURIComponent(query || ''));
      state.servers = Array.isArray(data && data.servers) ? data.servers : [];
    } catch (error) {
      if (!handleError(error, 'Could not search servers.')) {
        state.serversError = (error && error.message) || 'Could not search servers.';
      }
    } finally {
      state.loading.servers = false;
      if (state.tab === 'servers') renderServers();
    }
  }

  async function takeDownServer(server) {
    if (state.serverBusy) return;
    var reason = state.serverReason.trim();
    if (reason.length < 3) return;
    if (!window.confirm('Take down ' + (server.name || 'this server') + ' for every member? This cannot be undone.')) {
      return;
    }
    state.serverBusy = server.id;
    renderServers();
    try {
      await api('/api/admin/servers/' + encodeURIComponent(server.id) + '/delete', {
        method: 'POST',
        body: { reason: reason },
      });
      state.servers = (state.servers || []).filter(function (one) {
        return one.id !== server.id;
      });
      state.directory = (state.directory || []).filter(function (one) {
        return one.id !== server.id;
      });
      state.serverOpenId = null;
      state.serverReason = '';
      showAlert(
        'notice',
        (server.name || 'The server') + ' was taken down. Its members lost access and its data is removed.',
      );
    } catch (error) {
      handleError(error, 'Could not take down that server.');
    } finally {
      state.serverBusy = '';
      if (state.tab === 'servers') renderServers();
    }
  }

  /* ----------------------------------------------------------------- people */

  function renderPeople() {
    var panel = $('[data-admin-panel="people"]');
    if (!panel) return;
    clear(panel);
    panel.appendChild(
      el(
        'p',
        'admin-help',
        'Suspend an account to stop it from signing in, posting or using voice. A suspension closes every signed-in session and socket. Every change is kept in the audit log.',
      ),
    );
    var form = el('form', 'admin-search');
    var label = el('label', 'admin-label', 'Search people');
    label.setAttribute('for', 'operator-people-search');
    form.appendChild(label);
    var row = el('div', 'admin-search-row');
    var input = el('input', 'admin-input');
    input.id = 'operator-people-search';
    input.type = 'search';
    input.placeholder = 'Username or display name';
    input.value = state.usersQuery;
    input.addEventListener('input', function () {
      state.usersQuery = input.value;
    });
    row.appendChild(input);
    var button = el('button', 'button secondary small', state.loading.users ? 'Searching…' : 'Find people');
    button.type = 'submit';
    button.disabled = Boolean(state.loading.users);
    row.appendChild(button);
    form.appendChild(row);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      loadUsers(state.usersQuery);
    });
    panel.appendChild(form);

    if (state.usersError) {
      panel.appendChild(el('p', 'admin-empty admin-error', state.usersError));
      return;
    }
    if (state.users === null) {
      panel.appendChild(el('p', 'admin-empty', state.loading.users ? 'Loading people…' : 'Search for people to begin.'));
      return;
    }
    if (!state.users.length) {
      panel.appendChild(el('p', 'admin-empty', 'No accounts found.'));
      return;
    }
    state.users.forEach(function (user) {
      var card = el('article', 'admin-card');
      var top = el('div', 'admin-row');
      var info = el('div', 'admin-grow');
      var name = el('p', 'admin-line');
      name.appendChild(el('strong', '', user.displayName || 'Unknown'));
      name.appendChild(document.createTextNode(' @' + (user.username || '')));
      if (user.suspended) name.appendChild(el('span', 'admin-badge danger', 'Suspended'));
      if (user.suspensionExpired) name.appendChild(el('span', 'admin-badge warn', 'Suspension ended'));
      info.appendChild(name);
      info.appendChild(
        el(
          'p',
          'admin-muted',
          (user.plan || 'free') + ' plan · joined ' + formatDate(user.createdAt) + ' · ' +
            (user.guilds || 0) + ' server(s) · ' + (user.owned || 0) + ' owned · ' +
            (user.messages || 0) + ' message(s)',
        ),
      );
      if (user.suspended) {
        var until = user.suspendedUntil
          ? 'Suspended until ' + formatDate(user.suspendedUntil)
          : 'Suspended permanently';
        info.appendChild(
          el('p', 'admin-muted danger-text', until + (user.suspensionReason ? ' · ' + user.suspensionReason : '')),
        );
      } else if (user.suspensionExpired && user.suspensionReason) {
        info.appendChild(el('p', 'admin-muted', 'Last reason: ' + user.suspensionReason));
      }
      top.appendChild(info);
      if (user.suspended || user.suspensionExpired) {
        var clearButton = el(
          'button',
          'button secondary small',
          state.userBusy === user.id ? 'Clearing…' : 'Clear suspension',
        );
        clearButton.type = 'button';
        clearButton.disabled = state.userBusy === user.id;
        clearButton.addEventListener('click', function () {
          unsuspendUser(user);
        });
        top.appendChild(clearButton);
      } else {
        var open = state.userOpenId === user.id;
        var suspendButton = el('button', 'button danger small', open ? 'Cancel' : 'Suspend');
        suspendButton.type = 'button';
        suspendButton.disabled = state.userBusy === user.id;
        suspendButton.addEventListener('click', function () {
          state.userOpenId = open ? null : user.id;
          state.suspendReason = '';
          state.suspendHours = '168';
          renderPeople();
        });
        top.appendChild(suspendButton);
      }
      card.appendChild(top);

      if (state.userOpenId === user.id && !user.suspended && !user.suspensionExpired) {
        var sub = el('div', 'admin-confirm-box');
        var reasonLabel = el('label', 'admin-label', 'Reason for suspending @' + (user.username || ''));
        var reasonId = 'suspend-reason-' + user.id;
        reasonLabel.setAttribute('for', reasonId);
        sub.appendChild(reasonLabel);
        var reason = el('input', 'admin-input');
        reason.id = reasonId;
        reason.type = 'text';
        reason.maxLength = 500;
        reason.placeholder = 'Show this reason when they try to sign in.';
        reason.value = state.suspendReason;
        reason.addEventListener('input', function () {
          state.suspendReason = reason.value;
          confirmButton.disabled = state.userBusy === user.id || reason.value.trim().length < 3;
        });
        sub.appendChild(reason);
        var hoursLabel = el('label', 'admin-label', 'Suspension length for @' + (user.username || ''));
        var hoursId = 'suspend-hours-' + user.id;
        hoursLabel.setAttribute('for', hoursId);
        sub.appendChild(hoursLabel);
        var select = el('select', 'admin-input');
        select.id = hoursId;
        [['24', '1 day'], ['168', '7 days'], ['720', '30 days'], ['8760', '1 year'], ['permanent', 'Permanent']].forEach(function (entry) {
          var option = el('option', '', entry[1]);
          option.value = entry[0];
          select.appendChild(option);
        });
        select.value = state.suspendHours;
        select.addEventListener('change', function () {
          state.suspendHours = select.value;
        });
        sub.appendChild(select);
        var actions = el('div', 'admin-actions');
        var confirmButton = el(
          'button',
          'button danger small',
          state.userBusy === user.id ? 'Suspending…' : 'Confirm suspension',
        );
        confirmButton.type = 'button';
        confirmButton.disabled = state.userBusy === user.id || state.suspendReason.trim().length < 3;
        confirmButton.addEventListener('click', function () {
          suspendUser(user);
        });
        actions.appendChild(confirmButton);
        sub.appendChild(actions);
        card.appendChild(sub);
      }
      panel.appendChild(card);
    });
  }

  async function loadUsers(query) {
    if (state.loading.users) return;
    state.loading.users = true;
    state.usersError = '';
    if (state.tab === 'people') renderPeople();
    try {
      var data = await api('/api/admin/users?q=' + encodeURIComponent(query || ''));
      state.users = Array.isArray(data && data.users) ? data.users : [];
    } catch (error) {
      if (!handleError(error, 'Could not load people.')) {
        state.usersError = (error && error.message) || 'Could not load people.';
      }
    } finally {
      state.loading.users = false;
      if (state.tab === 'people') renderPeople();
    }
  }

  async function suspendUser(user) {
    if (state.userBusy) return;
    var reason = state.suspendReason.trim();
    if (reason.length < 3) return;
    state.userBusy = user.id;
    if (state.tab === 'people') renderPeople();
    try {
      var result = await api('/api/admin/users/' + encodeURIComponent(user.id) + '/suspend', {
        method: 'POST',
        body: {
          reason: reason,
          durationHours: state.suspendHours === 'permanent' ? null : Number(state.suspendHours),
        },
      });
      user.suspended = true;
      user.suspensionExpired = false;
      user.suspendedAt = Date.now();
      user.suspendedUntil = result ? result.suspendedUntil : null;
      user.suspensionReason = (result && result.suspensionReason) || reason;
      state.userOpenId = null;
      state.suspendReason = '';
      state.audit = null;
      showAlert('notice', '@' + user.username + ' is suspended and signed out on every device.');
    } catch (error) {
      handleError(error, 'Could not suspend that account.');
    } finally {
      state.userBusy = '';
      if (state.tab === 'people') renderPeople();
    }
  }

  async function unsuspendUser(user) {
    if (state.userBusy) return;
    state.userBusy = user.id;
    if (state.tab === 'people') renderPeople();
    try {
      await api('/api/admin/users/' + encodeURIComponent(user.id) + '/unsuspend', { method: 'POST' });
      user.suspended = false;
      user.suspensionExpired = false;
      user.suspendedUntil = null;
      user.suspensionReason = null;
      state.audit = null;
      showAlert('notice', '@' + user.username + ' can sign in again.');
    } catch (error) {
      handleError(error, 'Could not clear that suspension.');
    } finally {
      state.userBusy = '';
      if (state.tab === 'people') renderPeople();
    }
  }

  /* ------------------------------------------------------------------ audit */

  function renderAudit() {
    var panel = $('[data-admin-panel="audit"]');
    if (!panel) return;
    clear(panel);
    panel.appendChild(
      el(
        'p',
        'admin-help',
        'Every operator safety action is kept here with the time, the operator account and the reason. Only the operator can read this log.',
      ),
    );
    if (state.auditError) {
      panel.appendChild(el('p', 'admin-empty admin-error', state.auditError));
      return;
    }
    if (state.audit === null) {
      panel.appendChild(el('p', 'admin-empty', 'Loading audit log…'));
      return;
    }
    if (!state.audit.length) {
      panel.appendChild(el('p', 'admin-empty', 'No operator actions yet.'));
      return;
    }
    state.audit.forEach(function (entry) {
      var card = el('article', 'admin-card');
      var top = el('div', 'admin-row');
      top.appendChild(el('strong', '', ACTION_LABEL[entry.action] || entry.action || 'Action'));
      top.appendChild(el('time', 'admin-muted', formatDate(entry.createdAt)));
      card.appendChild(top);
      var line = el('p', 'admin-line');
      if (entry.targetName) line.appendChild(el('strong', '', entry.targetName));
      if (entry.detail) {
        line.appendChild(
          document.createTextNode((entry.targetName ? ' · ' : '') + entry.detail),
        );
      }
      card.appendChild(line);
      if (entry.reason) card.appendChild(messageBlock('Reason: ' + entry.reason));
      card.appendChild(el('p', 'admin-muted', 'By @' + (entry.actorName || 'operator')));
      panel.appendChild(card);
    });
  }

  async function loadAudit() {
    if (state.loading.audit) return;
    state.loading.audit = true;
    state.auditError = '';
    if (state.tab === 'audit') renderAudit();
    try {
      var data = await api('/api/admin/audit');
      state.audit = Array.isArray(data && data.entries) ? data.entries : [];
    } catch (error) {
      if (!handleError(error, 'Could not load the audit log.')) {
        state.auditError = (error && error.message) || 'Could not load the audit log.';
      }
    } finally {
      state.loading.audit = false;
      if (state.tab === 'audit') renderAudit();
    }
  }

  /* ---------------------------------------------------------------- numbers */

  function renderNumbers() {
    var panel = $('[data-admin-panel="numbers"]');
    if (!panel) return;
    clear(panel);
    panel.appendChild(
      el(
        'p',
        'admin-help',
        'Counters only: no name, address or message. Use this to see where a new person stops between the home page, an account, a server and the first message.',
      ),
    );
    if (state.numbersError) {
      panel.appendChild(el('p', 'admin-empty admin-error', state.numbersError));
      return;
    }
    if (state.numbers === null) {
      panel.appendChild(el('p', 'admin-empty', 'Loading numbers…'));
      return;
    }
    var numbers = state.numbers;
    var rates = Array.isArray(numbers.rates) ? numbers.rates : [];
    var grid = el('div', 'admin-grid');
    rates.forEach(function (step) {
      var card = el('div', 'admin-stat');
      card.appendChild(el('div', 'admin-stat-label', step.label || 'Step'));
      card.appendChild(el('div', 'admin-stat-value', step.rate === null ? '—' : String(step.rate) + '%'));
      card.appendChild(
        el(
          'div',
          'admin-muted',
          step.rate === null
            ? 'No data for this step yet.'
            : String(step.numerator) + ' of ' + String(step.denominator) + ' in this period.',
        ),
      );
      grid.appendChild(card);
    });
    panel.appendChild(grid);
    panel.appendChild(
      el(
        'p',
        'admin-muted',
        'These are event rates, not a person-by-person cohort. A rate can pass 100% when people who signed up earlier act in this period.',
      ),
    );

    var counts = {};
    (Array.isArray(numbers.rows) ? numbers.rows : []).forEach(function (row) {
      counts[String(row.day) + ':' + String(row.name)] = row.count;
    });
    var tableWrap = el('div', 'admin-table-wrap');
    var table = el('table', 'admin-table');
    var head = document.createElement('thead');
    var headRow = document.createElement('tr');
    var dayTh = el('th', '', 'Day (UTC)');
    headRow.appendChild(dayTh);
    METRICS.forEach(function (metric) {
      headRow.appendChild(el('th', '', metric[1]));
    });
    head.appendChild(headRow);
    table.appendChild(head);
    var body = document.createElement('tbody');
    var days = Array.isArray(numbers.days) ? numbers.days.slice().reverse() : [];
    days.forEach(function (day) {
      var row = document.createElement('tr');
      row.appendChild(el('td', 'admin-mono', day));
      METRICS.forEach(function (metric) {
        var value = counts[String(day) + ':' + metric[0]];
        row.appendChild(el('td', '', value === undefined ? '0' : String(value)));
      });
      body.appendChild(row);
    });
    table.appendChild(body);
    tableWrap.appendChild(table);
    panel.appendChild(tableWrap);
  }

  async function loadNumbers() {
    if (state.loading.numbers) return;
    state.loading.numbers = true;
    state.numbersError = '';
    if (state.tab === 'numbers') renderNumbers();
    try {
      state.numbers = await api('/api/admin/metrics?days=14');
      if (!state.numbers || typeof state.numbers !== 'object') state.numbers = {};
    } catch (error) {
      if (!handleError(error, 'Could not read the numbers.')) {
        state.numbersError = (error && error.message) || 'Could not read the numbers.';
      }
    } finally {
      state.loading.numbers = false;
      if (state.tab === 'numbers') renderNumbers();
    }
  }

  /* ------------------------------------------------------------------- boot */

  function ensureTab(tab) {
    if (tab === 'people' && state.users === null) return loadUsers('');
    if (tab === 'audit' && state.audit === null) return loadAudit();
    if (tab === 'numbers' && state.numbers === null) return loadNumbers();
    return Promise.resolve();
  }

  function setTab(tab) {
    state.tab = tab;
    renderTabs();
    renderPanel();
    ensureTab(tab).then(function () {
      if (state.tab === tab) renderPanel();
    });
  }

  function wire() {
    var tabs = document.querySelectorAll('[data-admin-tab]');
    Array.prototype.forEach.call(tabs, function (button) {
      button.addEventListener('click', function () {
        setTab(button.getAttribute('data-admin-tab') || 'reports');
      });
    });
    var alert = $('[data-admin-alert]');
    if (alert) alert.hidden = true;
  }

  async function boot() {
    wire();
    renderTabs();
    renderPanel();
    try {
      var me = await api('/api/me');
      var user = (me && me.user) || me || {};
      var who = $('[data-admin-user]');
      if (who && user.username) who.textContent = '@' + user.username;
    } catch (error) {
      if (handleError(error, 'Could not check your session.')) return;
      renderPanel();
      return;
    }
    var results = await Promise.all([
      api('/api/reports')
        .then(function (data) {
          state.reports = Array.isArray(data && data.reports) ? data.reports : [];
        })
        .catch(function (error) {
          state.reportsError = (error && error.message) || 'Could not load reports.';
          return error;
        }),
      api('/api/contact')
        .then(function (data) {
          state.notes = Array.isArray(data && data.messages) ? data.messages : [];
        })
        .catch(function (error) {
          state.notesError = (error && error.message) || 'Could not load private messages.';
          return error;
        }),
      api('/api/admin/directory')
        .then(function (data) {
          state.directory = Array.isArray(data && data.servers) ? data.servers : [];
        })
        .catch(function (error) {
          state.directoryError = (error && error.message) || 'Could not load the public directory.';
          return error;
        }),
    ]);
    var failure = results.find(function (item) {
      return item instanceof Error;
    });
    if (failure) {
      if (handleError(failure, 'Could not open the operator inbox.')) return;
    }
    renderTabs();
    if (state.tab === 'reports') renderReports();
    ensureTab(state.tab).then(function () {
      renderPanel();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
