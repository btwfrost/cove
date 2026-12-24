// Client for the Rust-rendered Cove web UI. It talks to the same-origin
// Rust HTTP API (`/api/*`) and WebSocket gateway (`/ws`). All user text is
// written with textContent; no API value is parsed as HTML.
(function () {
  'use strict';

  function $(selector, root) {
    return (root || document).querySelector(selector);
  }

  function $all(selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function safeColor(value, fallback) {
    var text = typeof value === 'string' ? value.trim() : '';
    if (/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?([0-9a-fA-F]{2})?$/.test(text)) return text;
    return fallback || '#8b7cf6';
  }

  function initialOf(text) {
    var value = String(text || '').trim();
    for (var i = 0; i < value.length; i += 1) {
      if (/[A-Za-z0-9]/.test(value.charAt(i))) return value.charAt(i).toUpperCase();
    }
    return '#';
  }

  function statusClass(status) {
    var value = String(status || 'offline').toLowerCase();
    if (value === 'online' || value === 'idle' || value === 'dnd' || value === 'invisible') return value;
    return 'offline';
  }

  function statusLabel(status) {
    var value = statusClass(status);
    if (value === 'online') return 'Online';
    if (value === 'idle') return 'Idle';
    if (value === 'dnd') return 'Do not disturb';
    if (value === 'invisible') return 'Invisible';
    return 'Offline';
  }

  function formatTime(value) {
    var number = Number(value);
    if (!isFinite(number) || number <= 0) return '';
    if (number < 1e12) number *= 1000;
    try {
      return new Date(number).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
    } catch (error) {
      return '';
    }
  }

  function formatSize(value) {
    var size = Number(value);
    if (!isFinite(size) || size <= 0) return '';
    if (size < 1024) return size + ' B';
    if (size < 1024 * 1024) return Math.round(size / 102.4) / 10 + ' KB';
    return Math.round(size / (1024 * 102.4)) / 10 + ' MB';
  }

  function channelIcon(type) {
    if (type === 'voice') return '🔊';
    if (type === 'forum') return '💬';
    if (type === 'stage') return '🎙';
    if (type === 'category') return '';
    return '#';
  }

  function safeUrl(value) {
    var text = typeof value === 'string' ? value : '';
    if (/^https?:\/\//i.test(text) || text.charAt(0) === '/') return text;
    return '#';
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
    return data || {};
  }

  /* ---------- Auth pages ---------- */

  function showAuthAlert(alertBox, kind, message) {
    alertBox.className = 'auth-alert ' + kind;
    alertBox.textContent = message;
    alertBox.hidden = false;
  }

  function initAuth(mode) {
    var form = $('[data-auth-form]');
    if (!form) return;
    var alertBox = $('[data-auth-alert]');
    if (!alertBox) {
      alertBox = el('div', 'auth-alert error');
      alertBox.setAttribute('role', 'alert');
      alertBox.setAttribute('data-auth-alert', '');
      alertBox.hidden = true;
      form.parentNode.insertBefore(alertBox, form);
    }
    var twofa = $('[data-twofa]', form);
    var codeInput = $('input[name="code"]', form);
    var submit = $('button[type="submit"]', form);
    var baseLabel = submit ? submit.textContent : '';
    var challenge = null;
    if (mode === 'verify-email' || mode === 'reset-password') {
      var params = new URLSearchParams(window.location.search);
      var presetUser = params.get('username') || params.get('identifier');
      var userField = form.elements.username;
      if (userField && presetUser && !userField.value) userField.value = presetUser;
      var identifierField = form.elements.identifier;
      if (identifierField && presetUser && !identifierField.value) identifierField.value = presetUser;
      var presetCode = params.get('code');
      if (codeInput && presetCode && !codeInput.value) codeInput.value = presetCode;
    }
    var resendButton = $('[data-resend-code]');
    if (resendButton) {
      resendButton.addEventListener('click', async function () {
        var field = form.elements.username;
        var username = field ? String(field.value || '').trim() : '';
        if (!username) {
          showAuthAlert(alertBox, 'error', 'Type your username first.');
          return;
        }
        resendButton.disabled = true;
        try {
          var sent = await api('/api/auth/resend-code', {
            method: 'POST',
            body: { username: username },
          });
          var text = (sent && sent.message) || 'A new code is on its way.';
          if (sent && sent.debugCode) text += ' Local code: ' + sent.debugCode;
          showAuthAlert(alertBox, 'notice', text);
        } catch (error) {
          showAuthAlert(alertBox, 'error', error.message || 'Could not send a new code.');
        } finally {
          resendButton.disabled = false;
        }
      });
    }

    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      alertBox.hidden = true;
      var values = {};
      Array.prototype.forEach.call(form.elements, function (field) {
        if (!field.name || field.type === 'submit') return;
        values[field.name] = field.type === 'checkbox' ? field.checked : field.value;
      });
      if (submit) submit.disabled = true;
      try {
        var result;
        if (mode === 'verify-email') {
          result = await api('/api/auth/verify-email', {
            method: 'POST',
            body: {
              username: String(values.username || '').trim(),
              code: String(values.code || '').trim(),
            },
          });
          if (result && (result.user || result.ok)) {
            window.location.href = '/app';
            return;
          }
          showAuthAlert(alertBox, 'error', 'Could not verify that code.');
          return;
        }
        if (mode === 'forgot-password') {
          result = await api('/api/auth/forgot-password', {
            method: 'POST',
            body: { identifier: String(values.identifier || '').trim() },
          });
          var forgotText = (result && result.message) || 'If that account has a verified email, a reset code is on its way.';
          if (result && result.debugCode) forgotText += ' Local code: ' + result.debugCode;
          showAuthAlert(alertBox, 'notice', forgotText);
          return;
        }
        if (mode === 'reset-password') {
          result = await api('/api/auth/reset-password', {
            method: 'POST',
            body: {
              identifier: String(values.identifier || '').trim(),
              code: String(values.code || '').trim(),
              password: values.password,
            },
          });
          var resetText = (result && result.message) || 'Your password is changed. Sign in with the new one.';
          showAuthAlert(alertBox, 'notice', resetText);
          return;
        }
        if (challenge) {
          result = await api('/api/auth/2fa', {
            method: 'POST',
            body: { challenge: challenge, code: String(values.code || '').trim() },
          });
          if (result && (result.user || result.ok)) {
            window.location.href = '/app';
            return;
          }
          showAuthAlert(alertBox, 'error', 'Wrong code. Try again.');
          return;
        }
        if (mode === 'register') {
          result = await api('/api/auth/register', {
            method: 'POST',
            body: {
              username: values.username,
              displayName: values.displayName,
              email: values.email,
              password: values.password,
            },
          });
        } else {
          result = await api('/api/auth/login', {
            method: 'POST',
            body: { username: values.username, password: values.password },
          });
        }
        if (result && result.twoFactor) {
          challenge = result.challenge;
          if (twofa) twofa.hidden = false;
          if (submit) submit.textContent = 'Verify code';
          if (codeInput) codeInput.focus();
          return;
        }
        if (result && result.verifyEmail) {
          var verifyName = encodeURIComponent(result.username || values.username || '');
          window.location.href = '/verify-email?username=' + verifyName;
          return;
        }
        if (result && result.verify) {
          var verifyUrl = '/verify-email?username=' + encodeURIComponent(values.username || '');
          if (result.debugCode) verifyUrl += '&code=' + encodeURIComponent(result.debugCode);
          window.location.href = verifyUrl;
          return;
        }
        if (result && (result.user || result.ok)) {
          window.location.href = '/app';
          return;
        }
        showAuthAlert(alertBox, 'error', 'Could not sign in.');
      } catch (error) {
        showAuthAlert(alertBox, 'error', error.message || 'Something went wrong.');
      } finally {
        if (submit) {
          submit.disabled = false;
          if (!challenge) submit.textContent = baseLabel;
        }
      }
    });
  }

  /* ---------- App shell ---------- */

  function initApp() {
    var state = {
      user: null,
      guilds: [],
      readState: {},
      channelMeta: {},
      initialMessages: null,
      activeGuildId: null,
      activeChannelId: null,
      messages: [],
      view: 'guild',
      dms: [],
      dmsLoaded: false,
      activeDmId: null,
      dmMessages: [],
      dmLoaded: {},
      friends: { friends: [], incoming: [], outgoing: [] },
      friendsLoaded: false,
      friendSearchResults: null,
      blocks: [],
      uploads: [],
      uploading: false,
      appearance: null,
      flags: {},
      membersById: {},
      usersById: {},
      authors: {},
      connection: 'connecting',
      socket: null,
      closed: false,
      lastTypingAt: 0,
      typingTimer: null,
      typingHideTimer: null,
      heartbeatTimer: null,
      reconnectTimer: null,
    };

    var messageScroll = document.getElementById('message-scroll');
    var noticeBox = $('[data-app-notice]');

    function showNotice(message) {
      if (!noticeBox) return;
      noticeBox.textContent = message || '';
      noticeBox.hidden = !message;
    }

    function setComposerHint(message, isError) {
      var hint = $('[data-composer-hint]');
      if (!hint) return;
      hint.textContent = message || '';
      hint.className = isError ? 'composer-hint error' : 'composer-hint';
    }

    function activeGuild() {
      for (var i = 0; i < state.guilds.length; i += 1) {
        if (state.guilds[i].id === state.activeGuildId) return state.guilds[i];
      }
      return null;
    }

    function findChannel(channelId) {
      for (var i = 0; i < state.guilds.length; i += 1) {
        var channels = state.guilds[i].channels || [];
        for (var j = 0; j < channels.length; j += 1) {
          if (channels[j].id === channelId) {
            return { guild: state.guilds[i], channel: channels[j] };
          }
        }
      }
      return null;
    }

    function activeChannel() {
      if (!state.activeChannelId) return null;
      var found = findChannel(state.activeChannelId);
      return found ? found.channel : null;
    }

    function rememberUser(user) {
      if (!user || !user.id) return;
      state.usersById[user.id] = user;
    }

    function rememberAuthor(author) {
      if (!author || !author.id) return;
      state.authors[author.id] = author;
      rememberUser(author);
    }

    function memberLabel(member) {
      if (!member) return 'Unknown user';
      return member.nickname || member.displayName || member.username || 'User';
    }

    function authorFor(message) {
      if (message.author && typeof message.author === 'object' && message.author.id) {
        rememberAuthor(message.author);
        return message.author;
      }
      var id = message.authorId;
      var author = state.membersById[id] || state.usersById[id] || state.authors[id];
      if (!author && state.user && state.user.id === id) author = state.user;
      return (
        author || {
          id: id,
          username: 'user',
          displayName: 'Unknown user',
          accent: '#8b7cf6',
          avatarColor: '#8b7cf6',
          status: 'offline',
          isBot: false,
        }
      );
    }

    function avatarNode(user, size) {
      var node = el('span', 'avatar' + (size ? ' ' + size : ''));
      node.style.background = safeColor(user && (user.accent || user.avatarColor));
      if (user && user.avatarUrl) {
        var img = el('img');
        img.src = safeUrl(user.avatarUrl);
        img.alt = '';
        node.appendChild(img);
      } else {
        node.appendChild(document.createTextNode(initialOf(memberLabel(user))));
      }
      var dot = el('span', 'presence-dot ' + statusClass(user && user.status));
      dot.title = statusLabel(user && user.status);
      node.appendChild(dot);
      return node;
    }

    function guildUnread(guild) {
      var channels = guild.channels || [];
      for (var i = 0; i < channels.length; i += 1) {
        var channel = channels[i];
        if (channel.type !== 'text' && channel.type !== 'forum') continue;
        if (channel.id === state.activeChannelId) continue;
        var last = Number(state.channelMeta[channel.id] || 0);
        var read = Number(state.readState[channel.id] || 0);
        if (last > read) return true;
      }
      return false;
    }

    function renderGuildRail() {
      var rail = $('[data-guild-rail]');
      if (!rail) return;
      rail.textContent = '';
      var home = el('a', 'rail-home', 'C');
      home.href = '/app';
      home.title = 'Home';
      home.setAttribute('aria-label', 'Home');
      home.setAttribute('data-view-guild', '');
      rail.appendChild(home);
      var dmButton = el('a', 'rail-home rail-dm' + (state.view !== 'guild' ? ' active' : ''), '✉');
      dmButton.href = '/app?view=dms';
      dmButton.title = 'Direct messages';
      dmButton.setAttribute('aria-label', 'Direct messages');
      dmButton.setAttribute('data-view-dms', '');
      rail.appendChild(dmButton);
      rail.appendChild(el('div', 'rail-divider'));
      state.guilds.forEach(function (guild) {
        var isActive = guild.id === state.activeGuildId;
        var classes = 'guild-pill';
        if (isActive) classes += ' active';
        if (!isActive && guildUnread(guild)) classes += ' has-unread';
        var pill = el('a', classes);
        pill.setAttribute('data-guild-id', guild.id);
        pill.href = '/app?guild=' + encodeURIComponent(guild.id);
        pill.title = guild.name || 'Server';
        pill.setAttribute('aria-label', guild.name || 'Server');
        if (guild.iconUrl) {
          var img = el('img');
          img.src = safeUrl(guild.iconUrl);
          img.alt = '';
          pill.appendChild(img);
        } else {
          var fallback = el('span', 'guild-fallback', initialOf(guild.name || '#'));
          fallback.style.background = safeColor(guild.iconColor);
          pill.appendChild(fallback);
        }
        rail.appendChild(pill);
      });
    }

    function dmTitle(dm) {
      if (!dm) return 'Conversation';
      if (dm.isGroup) return dm.name || 'Group';
      return memberLabel(dm.peer);
    }

    function rememberDmPayload(payload, fallbackId) {
      if (!payload) return null;
      var dm = payload.dm && typeof payload.dm === 'object' ? payload.dm : payload;
      if (!dm || !dm.id) dm = { id: fallbackId };
      if (dm.id) {
        var entry = null;
        for (var i = 0; i < state.dms.length; i += 1) {
          if (state.dms[i].dm && state.dms[i].dm.id === dm.id) {
            entry = state.dms[i];
            break;
          }
        }
        if (!entry) {
          entry = { dm: dm, unread: payload.unread || 0 };
          state.dms.unshift(entry);
        } else {
          if (payload.dm) {
            Object.keys(dm).forEach(function (key) {
              entry.dm[key] = dm[key];
            });
          }
          if (payload.unread !== undefined) entry.unread = payload.unread;
        }
        if (entry.dm && entry.dm.peer) rememberUser(entry.dm.peer);
        if (entry.dm && Array.isArray(entry.dm.members)) {
          entry.dm.members.forEach(rememberUser);
        }
        return entry;
      }
      return null;
    }

    function findDmEntry(dmId) {
      for (var i = 0; i < state.dms.length; i += 1) {
        if (state.dms[i].dm && state.dms[i].dm.id === dmId) return state.dms[i];
      }
      return null;
    }

    function activeDmEntry() {
      if (!state.activeDmId) return null;
      return findDmEntry(state.activeDmId);
    }

    function syncSidebarTab() {
      $all('[data-view-guild]').forEach(function (node) {
        node.classList.toggle('active', state.view === 'guild');
      });
      $all('[data-view-dms]').forEach(function (node) {
        if (node.classList.contains('sidebar-nav-button')) {
          node.classList.toggle('active', state.view === 'dms');
        }
      });
      $all('[data-view-friends]').forEach(function (node) {
        node.classList.toggle('active', state.view === 'friends');
      });
    }

    function renderDmList(list) {
      if (!state.dmsLoaded) {
        list.appendChild(el('div', 'channel-empty', 'Loading conversations…'));
        return;
      }
      var pending = state.dms.filter(function (entry) {
        return entry.dm && entry.dm.requestState === 'pending';
      });
      var accepted = state.dms.filter(function (entry) {
        return entry.dm && entry.dm.requestState !== 'pending';
      });
      if (!state.dms.length) {
        list.appendChild(
          el('div', 'channel-empty', 'No conversations yet. Open a friend and choose Message to start one.'),
        );
        return;
      }
      pending.forEach(function (entry) {
        var dm = entry.dm;
        var row = el('div', 'dm-request-row');
        var pendingLink = el('a', 'dm-row-name', dmTitle(dm));
        pendingLink.href = '/app?dm=' + encodeURIComponent(dm.id);
        pendingLink.setAttribute('data-dm-id', dm.id);
        pendingLink.title = dmTitle(dm);
        row.appendChild(pendingLink);
        if (dm.requestedBy && state.user && dm.requestedBy !== state.user.id) {
          var actions = el('div', 'dm-request-actions');
          var accept = el('button', 'button small', 'Accept');
          accept.type = 'button';
          accept.setAttribute('data-dm-accept', dm.id);
          var decline = el('button', 'button ghost small', 'Decline');
          decline.type = 'button';
          decline.setAttribute('data-dm-decline', dm.id);
          actions.appendChild(accept);
          actions.appendChild(decline);
          row.appendChild(actions);
        } else {
          row.appendChild(el('div', 'dm-row-meta', 'Request sent'));
        }
        list.appendChild(row);
      });
      accepted.forEach(function (entry) {
        var dm = entry.dm;
        var row = el('a', 'channel-row' + (dm.id === state.activeDmId ? ' active' : '') + (entry.unread ? ' unread' : ''));
        row.href = '/app?dm=' + encodeURIComponent(dm.id);
        row.setAttribute('data-dm-id', dm.id);
        row.title = dmTitle(dm);
        row.appendChild(el('span', 'channel-icon', dm.isGroup ? '👥' : '@'));
        row.appendChild(el('span', 'channel-name', dmTitle(dm)));
        if (entry.unread) row.appendChild(el('span', 'channel-badge', entry.unread));
        list.appendChild(row);
      });
    }

    function renderFriendsList(list) {
      var search = el('form', 'friend-search');
      var input = el('input');
      input.type = 'search';
      input.placeholder = 'Find people by username';
      input.setAttribute('aria-label', 'Find people by username');
      input.setAttribute('data-friend-search-input', '');
      var searchButton = el('button', 'button small', 'Search');
      searchButton.type = 'submit';
      search.appendChild(input);
      search.appendChild(searchButton);
      search.addEventListener('submit', function (event) {
        event.preventDefault();
        runFriendSearch(input.value);
      });
      list.appendChild(search);
      if (state.friendSearchResults) {
        var results = el('div', 'friend-group');
        results.appendChild(el('div', 'channel-section-title', 'Search results'));
        if (!state.friendSearchResults.length) {
          results.appendChild(el('div', 'channel-empty', 'No people matched that name.'));
        }
        state.friendSearchResults.forEach(function (user) {
          rememberUser(user);
          var row = el('div', 'friend-row');
          var name = el('span', 'friend-name', memberLabel(user));
          row.appendChild(name);
          var add = el('button', 'button small', 'Add friend');
          add.type = 'button';
          add.setAttribute('data-friend-request', user.username || '');
          row.appendChild(add);
          results.appendChild(row);
        });
        list.appendChild(results);
      }
      if (!state.friendsLoaded) {
        list.appendChild(el('div', 'channel-empty', 'Loading friends…'));
        return;
      }
      var incoming = state.friends.incoming || [];
      var outgoing = state.friends.outgoing || [];
      var friends = state.friends.friends || [];
      if (incoming.length) {
        var inGroup = el('div', 'friend-group');
        inGroup.appendChild(el('div', 'channel-section-title', 'Requests — ' + incoming.length));
        incoming.forEach(function (item) {
          var user = item.user || item;
          rememberUser(user);
          var row = el('div', 'friend-row');
          row.appendChild(el('span', 'friend-name', memberLabel(user)));
          var accept = el('button', 'button small', 'Accept');
          accept.type = 'button';
          accept.setAttribute('data-friend-accept', user.id || '');
          var decline = el('button', 'button ghost small', 'Decline');
          decline.type = 'button';
          decline.setAttribute('data-friend-decline', user.id || '');
          row.appendChild(accept);
          row.appendChild(decline);
          inGroup.appendChild(row);
        });
        list.appendChild(inGroup);
      }
      if (outgoing.length) {
        var outGroup = el('div', 'friend-group');
        outGroup.appendChild(el('div', 'channel-section-title', 'Sent — ' + outgoing.length));
        outgoing.forEach(function (item) {
          var user = item.user || item;
          var row = el('div', 'friend-row pending');
          row.appendChild(el('span', 'friend-name', memberLabel(user)));
          row.appendChild(el('span', 'dm-row-meta', 'Pending'));
          outGroup.appendChild(row);
        });
        list.appendChild(outGroup);
      }
      var friendGroup = el('div', 'friend-group');
      friendGroup.appendChild(el('div', 'channel-section-title', 'Friends — ' + friends.length));
      if (!friends.length) {
        friendGroup.appendChild(el('div', 'channel-empty', 'No friends yet. Search by username to add someone.'));
      }
      friends.forEach(function (user) {
        rememberUser(user);
        var row = el('div', 'friend-row');
        row.appendChild(el('span', 'friend-name', memberLabel(user)));
        var message = el('button', 'button small', 'Message');
        message.type = 'button';
        message.setAttribute('data-dm-open-user', user.id || '');
        var remove = el('button', 'button ghost small', 'Remove');
        remove.type = 'button';
        remove.setAttribute('data-friend-remove', user.id || '');
        row.appendChild(message);
        row.appendChild(remove);
        friendGroup.appendChild(row);
      });
      list.appendChild(friendGroup);
      if (state.blocks.length) {
        var blockGroup = el('div', 'friend-group');
        blockGroup.appendChild(el('div', 'channel-section-title', 'Blocked — ' + state.blocks.length));
        state.blocks.forEach(function (item) {
          var user = item.user || item;
          if (user && user.id) rememberUser(user);
          var row = el('div', 'friend-row');
          row.appendChild(el('span', 'friend-name', user ? memberLabel(user) : 'Blocked user'));
          var unblock = el('button', 'button ghost small', 'Unblock');
          unblock.type = 'button';
          unblock.setAttribute('data-unblock-user', user && user.id ? user.id : '');
          row.appendChild(unblock);
          blockGroup.appendChild(row);
        });
        list.appendChild(blockGroup);
      }
    }

    function renderChannels() {
      var nameNode = $('[data-guild-name]');
      var metaNode = $('[data-guild-meta]');
      var sectionTitle = $('[data-channel-section-title]');
      var list = $('[data-channel-list]');
      syncSidebarTab();
      if (!list) return;
      list.textContent = '';
      if (state.view === 'dms') {
        if (nameNode) nameNode.textContent = 'Direct messages';
        if (metaNode) metaNode.textContent = state.dms.length + ' conversation' + (state.dms.length === 1 ? '' : 's');
        if (sectionTitle) sectionTitle.textContent = 'Conversations';
        renderDmList(list);
        return;
      }
      if (state.view === 'friends') {
        if (nameNode) nameNode.textContent = 'Friends';
        if (metaNode) metaNode.textContent = 'People you talk to';
        if (sectionTitle) sectionTitle.textContent = 'Friends';
        renderFriendsList(list);
        return;
      }
      var guild = activeGuild();
      if (nameNode) nameNode.textContent = guild ? guild.name || 'Server' : 'Cove';
      var members = guild ? guild.members || [] : [];
      var humans = members.filter(function (member) {
        return !member.isBot;
      }).length;
      if (metaNode) metaNode.textContent = humans + ' member' + (humans === 1 ? '' : 's');
      if (sectionTitle) sectionTitle.textContent = 'Channels';
      var channels = guild ? (guild.channels || []).filter(function (channel) {
        return channel.type !== 'category';
      }) : [];
      if (!channels.length) {
        list.appendChild(el('div', 'channel-empty', 'No channels yet.'));
        return;
      }
      channels.forEach(function (channel) {
        var isActive = channel.id === state.activeChannelId;
        var last = Number(state.channelMeta[channel.id] || 0);
        var read = Number(state.readState[channel.id] || 0);
        var unread = !isActive && (channel.type === 'text' || channel.type === 'forum') && last > read;
        var classes = 'channel-row';
        if (isActive) classes += ' active';
        else if (unread) classes += ' unread';
        var row = el('a', classes);
        row.setAttribute('data-channel-id', channel.id);
        row.setAttribute('data-channel-type', channel.type || 'text');
        row.href = '/app?channel=' + encodeURIComponent(channel.id);
        row.title = channel.name || 'channel';
        row.appendChild(el('span', 'channel-icon', channelIcon(channel.type)));
        row.appendChild(el('span', 'channel-name', channel.name || 'unnamed'));
        if (channel.type === 'voice' || channel.type === 'stage') {
          row.appendChild(el('span', 'voice-hint', 'voice not connected'));
        }
        list.appendChild(row);
      });
    }

    function renderChatHeader() {
      var header = $('[data-chat-header]');
      if (!header) return;
      header.textContent = '';
      var title = el('div', 'chat-title');
      if (state.view === 'dms') {
        var entry = activeDmEntry();
        var dm = entry ? entry.dm : null;
        title.appendChild(el('span', 'channel-icon', dm && dm.isGroup ? '👥' : '@'));
        title.lastChild.setAttribute('aria-hidden', 'true');
        title.appendChild(el('h2', '', dm ? dmTitle(dm) : 'Direct messages'));
        if (dm && dm.requestState === 'pending') {
          title.appendChild(el('span', 'chat-topic', 'Message request'));
        }
      } else if (state.view === 'friends') {
        title.appendChild(el('span', 'channel-icon', '👥'));
        title.lastChild.setAttribute('aria-hidden', 'true');
        title.appendChild(el('h2', '', 'Friends'));
      } else {
        var channel = activeChannel();
        if (channel) {
          title.appendChild(el('span', 'channel-icon', channelIcon(channel.type)));
          title.lastChild.setAttribute('aria-hidden', 'true');
          title.appendChild(el('h2', '', channel.name || 'channel'));
          if (channel.topic) {
            title.appendChild(el('span', 'chat-topic', channel.topic));
          }
          if (channel.type === 'voice' || channel.type === 'stage') {
            title.appendChild(el('span', 'chat-topic', 'Voice controls are not connected in this Rust web UI yet.'));
          }
        } else {
          title.appendChild(el('h2', '', 'No channel selected'));
        }
      }
      header.appendChild(title);
      header.appendChild(el('div', 'chat-spacer'));
      var labels = { online: 'Connected', connecting: 'Connecting', offline: 'Offline' };
      var badge = el('span', 'connection-badge ' + state.connection, labels[state.connection] || 'Offline');
      badge.title = 'Gateway connection';
      badge.setAttribute('data-connection', '');
      header.appendChild(badge);
      var toggle = el('button', 'chat-toggle-members', 'Members');
      toggle.type = 'button';
      toggle.setAttribute('data-members-toggle', '');
      toggle.setAttribute('aria-label', 'Toggle members');
      header.appendChild(toggle);
      setConnection(state.connection);
    }

    function setConnection(status) {
      state.connection = status;
      var badge = $('[data-connection]');
      if (!badge) return;
      var labels = { online: 'Connected', connecting: 'Connecting', offline: 'Offline' };
      badge.className = 'connection-badge ' + status;
      badge.textContent = labels[status] || 'Offline';
    }

    function emptyState(title, detail) {
      var wrap = el('div', 'empty-state');
      var mark = el('div', 'empty-mark', '💬');
      mark.setAttribute('aria-hidden', 'true');
      wrap.appendChild(mark);
      wrap.appendChild(el('h3', '', title));
      wrap.appendChild(el('p', '', detail));
      return wrap;
    }

    function attachmentNode(attachment) {
      var link = el('a', 'attachment');
      link.href = safeUrl(attachment.url);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      var kind = attachment.type || 'file';
      var icon = kind === 'image' ? '🖼' : kind === 'video' ? '🎬' : kind === 'audio' ? '🎵' : '📄';
      link.appendChild(el('span', 'file-icon', icon));
      var meta = el('span');
      meta.appendChild(el('span', 'file-name', attachment.name || 'file'));
      var size = formatSize(attachment.size);
      if (size) {
        meta.appendChild(document.createElement('br'));
        meta.appendChild(el('span', 'file-size', size));
      }
      link.appendChild(meta);
      return link;
    }

    function messageNode(message) {
      var author = authorFor(message);
      var classes = 'message';
      if (message.pending) classes += ' pending';
      if (message.pinned) classes += ' pinned';
      if (message.system) classes += ' system';
      var article = el('article', classes);
      article.setAttribute('data-message-id', message.id || '');
      article.appendChild(avatarNode(author, 'large'));

      var content = el('div', 'message-content');
      if (message.replyTo && typeof message.replyTo === 'object') {
        var reply = el('div', 'reply-ref');
        reply.appendChild(
          el('span', 'reply-author', message.replyTo.authorName || message.replyTo.author || 'Reply'),
        );
        reply.appendChild(
          el('span', 'reply-snippet', message.replyTo.content || message.replyTo.snippet || ''),
        );
        content.appendChild(reply);
      }
      var head = el('div', 'message-head');
      var authorName = el('span', 'author', memberLabel(author));
      authorName.style.color = safeColor(author.accent);
      head.appendChild(authorName);
      if (author.isBot) head.appendChild(el('span', 'bot-tag', 'BOT'));
      var timestamp = formatTime(message.createdAt);
      if (timestamp) head.appendChild(el('span', 'timestamp', timestamp));
      if (message.editedAt) head.appendChild(el('span', 'edited', '(edited)'));
      if (message.pending) head.appendChild(el('span', 'pending-tag', 'Sending…'));
      if (message.pinned) {
        var pin = el('span', 'pin-mark', '📌');
        pin.title = 'Pinned message';
        head.appendChild(pin);
      }
      content.appendChild(head);
      content.appendChild(el('div', 'message-body', message.content || ''));

      if (Array.isArray(message.attachments) && message.attachments.length) {
        var attachments = el('div', 'attachments');
        message.attachments.forEach(function (attachment) {
          attachments.appendChild(attachmentNode(attachment));
        });
        content.appendChild(attachments);
      }

      if (message.reactions && typeof message.reactions === 'object') {
        var reactions = el('div', 'reactions');
        Object.keys(message.reactions).forEach(function (emoji) {
          var users = message.reactions[emoji];
          if (!Array.isArray(users) || !users.length) return;
          var mine = state.user && users.indexOf(state.user.id) !== -1;
          var chip = el('span', mine ? 'reaction mine' : 'reaction');
          chip.title = users.length + ' reaction' + (users.length === 1 ? '' : 's');
          chip.appendChild(el('span', 'emoji', emoji));
          chip.appendChild(el('span', 'count', users.length));
          reactions.appendChild(chip);
        });
        if (reactions.childNodes.length) content.appendChild(reactions);
      }
      article.appendChild(content);
      return article;
    }

    function renderMessages() {
      if (!messageScroll) return;
      var wasNearBottom =
        messageScroll.scrollHeight - messageScroll.scrollTop - messageScroll.clientHeight < 80;
      messageScroll.textContent = '';
      if (state.view === 'friends') {
        messageScroll.appendChild(
          emptyState('Friends', 'Search for people by username, accept requests, or open a conversation.'),
        );
        return;
      }
      if (state.view === 'dms') {
        var entry = activeDmEntry();
        var dm = entry ? entry.dm : null;
        if (!dm) {
          messageScroll.appendChild(
            emptyState('Direct messages', 'Pick a conversation or open a friend and choose Message.'),
          );
          return;
        }
        if (dm.requestState === 'pending') {
          var pendingBox = el('div', 'notice dm-pending');
          var requestedByMe = dm.requestedBy && state.user && dm.requestedBy === state.user.id;
          if (entry.unread) pendingBox.classList.add('dm-unread');
          pendingBox.appendChild(
            el(
              'span',
              '',
              requestedByMe
                ? 'Waiting for them to accept your message request.'
                : (dm.peer ? memberLabel(dm.peer) : 'Someone') + ' wants to message you.',
            ),
          );
          if (!requestedByMe) {
            var acceptBtn = el('button', 'button small', 'Accept');
            acceptBtn.type = 'button';
            acceptBtn.setAttribute('data-dm-accept', dm.id);
            var declineBtn = el('button', 'button ghost small', 'Decline');
            declineBtn.type = 'button';
            declineBtn.setAttribute('data-dm-decline', dm.id);
            pendingBox.appendChild(acceptBtn);
            pendingBox.appendChild(declineBtn);
          }
          messageScroll.appendChild(pendingBox);
        }
        if (!state.dmMessages.length) {
          messageScroll.appendChild(
            emptyState(dmTitle(dm), 'No messages here yet. Say hello.'),
          );
          return;
        }
        var dmList = el('div', 'message-list');
        state.dmMessages.forEach(function (message) {
          dmList.appendChild(messageNode(message));
        });
        messageScroll.appendChild(dmList);
        if (wasNearBottom) messageScroll.scrollTop = messageScroll.scrollHeight;
        return;
      }
      var channel = activeChannel();
      if (!channel || (channel.type !== 'text' && channel.type !== 'forum')) {
        var title = 'Start the conversation';
        var detail = 'Pick a text channel to read and send messages.';
        if (channel) {
          title = 'Channel preview';
          detail =
            channel.type === 'voice' || channel.type === 'stage'
              ? 'Voice and stage controls are not connected in this Rust web UI yet.'
              : 'This channel type is not connected in this Rust web UI slice yet.';
        }
        messageScroll.appendChild(emptyState(title, detail));
        return;
      }
      if (!state.messages.length) {
        messageScroll.appendChild(
          emptyState(
            'Welcome to #' + (channel.name || 'channel'),
            'No messages here yet. Say hello or share a link to get started.',
          ),
        );
        return;
      }
      var list = el('div', 'message-list');
      state.messages.forEach(function (message) {
        list.appendChild(messageNode(message));
      });
      messageScroll.appendChild(list);
      if (wasNearBottom) messageScroll.scrollTop = messageScroll.scrollHeight;
    }

    function scrollToBottom() {
      if (messageScroll) messageScroll.scrollTop = messageScroll.scrollHeight;
    }

    function renderMembers() {
      var sidebar = $('[data-member-sidebar]');
      if (!sidebar) return;
      sidebar.textContent = '';
      var guild = activeGuild();
      var members = guild ? guild.members || [] : [];
      var groups = [
        { key: 'owner', heading: 'Owner', rows: [] },
        { key: 'staff', heading: 'Staff', rows: [] },
        { key: 'online', heading: 'Online', rows: [] },
        { key: 'offline', heading: 'Offline', rows: [] },
      ];
      members.forEach(function (member) {
        var role = String(member.role || '').toLowerCase();
        if (role === 'owner') groups[0].rows.push(member);
        else if (role === 'admin' || member.isBot) groups[1].rows.push(member);
        else if (['online', 'idle', 'dnd'].indexOf(statusClass(member.status)) !== -1) groups[2].rows.push(member);
        else groups[3].rows.push(member);
      });
      if (!members.length) {
        sidebar.appendChild(el('div', 'member-group-title', 'Members'));
        sidebar.appendChild(el('div', 'channel-empty', 'No members to show.'));
        return;
      }
      groups.forEach(function (group) {
        if (!group.rows.length) return;
        sidebar.appendChild(el('div', 'member-group-title', group.heading + ' — ' + group.rows.length));
        group.rows.forEach(function (member) {
          var offline = statusClass(member.status) === 'offline' || statusClass(member.status) === 'invisible';
          var row = el('div', offline ? 'member-row offline' : 'member-row');
          row.setAttribute('data-member-id', member.id || '');
          row.title = memberLabel(member) + ' · ' + statusLabel(member.status);
          row.appendChild(avatarNode(member, 'small'));
          var meta = el('div', 'member-meta');
          var name = el('div', 'member-name', memberLabel(member));
          if (member.isBot) name.appendChild(el('span', 'bot-tag', 'BOT'));
          meta.appendChild(name);
          var role = String(member.role || '').toLowerCase();
          var roleLabel = role === 'owner' ? 'Owner' : role === 'admin' ? 'Admin' : role === 'member' ? 'Member' : '';
          if (roleLabel) meta.appendChild(el('div', 'member-role', roleLabel));
          row.appendChild(meta);
          sidebar.appendChild(row);
        });
      });
    }

    function renderUser() {
      var panel = $('[data-user-panel]');
      if (!panel || !state.user) return;
      panel.textContent = '';
      panel.appendChild(avatarNode(state.user, 'small'));
      var meta = el('div', 'user-meta');
      meta.appendChild(el('div', 'user-name', memberLabel(state.user)));
      var statusText = statusLabel(state.user.status);
      var custom = state.user.customStatus;
      if (custom && typeof custom === 'object') {
        var customText = custom.text || custom.emoji || '';
        if (customText) statusText += ' · ' + customText;
      }
      meta.appendChild(el('div', 'user-status', statusText));
      panel.appendChild(meta);
      var settings = el('button', 'icon-button', '⚙');
      settings.type = 'button';
      settings.title = 'Settings';
      settings.setAttribute('aria-label', 'Settings');
      settings.setAttribute('data-open-settings', '');
      panel.appendChild(settings);
      var logout = el('a', 'icon-button', '⏻');
      logout.href = '/login';
      logout.title = 'Sign out';
      logout.setAttribute('aria-label', 'Sign out');
      logout.setAttribute('data-logout', '');
      panel.appendChild(logout);
    }

    function renderComposer() {
      var panel = $('[data-composer]');
      var input = $('[data-composer-input]');
      if (!panel || !input) return;
      var usable = false;
      var placeholder = 'Pick a channel to start typing';
      var disabledByFlags = false;
      if (state.view === 'dms') {
        var entry = activeDmEntry();
        usable = !!entry;
        placeholder = entry
          ? 'Message ' + (entry.dm.isGroup ? dmTitle(entry.dm) : '@' + dmTitle(entry.dm))
          : 'Pick a conversation to start typing';
      } else if (state.view === 'friends') {
        usable = false;
        placeholder = 'Pick a conversation or channel to start typing';
      } else {
        var channel = activeChannel();
        usable = !!(channel && (channel.type === 'text' || channel.type === 'forum'));
        if (channel && (channel.type === 'voice' || channel.type === 'stage')) {
          placeholder = 'Voice controls are not connected in this Rust web UI yet';
        } else if (usable) {
          placeholder = 'Message #' + (channel.name || 'channel');
        }
        disabledByFlags = state.flags.canSend === false;
      }
      input.disabled = !usable;
      input.placeholder = placeholder;
      input.setAttribute('aria-label', placeholder);
      if (!usable || disabledByFlags) {
        panel.classList.add('disabled');
      } else {
        panel.classList.remove('disabled');
      }
    }

    function renderUploads() {
      var tray = $('[data-composer-attachments]');
      if (!tray) return;
      tray.textContent = '';
      tray.hidden = !state.uploads.length;
      state.uploads.forEach(function (item, index) {
        var chip = el('span', 'upload-chip');
        chip.appendChild(el('span', 'upload-chip-name', item.name || 'file'));
        var remove = el('button', 'upload-chip-remove', '✕');
        remove.type = 'button';
        remove.setAttribute('aria-label', 'Remove ' + (item.name || 'file'));
        remove.setAttribute('data-remove-upload', String(index));
        chip.appendChild(remove);
        tray.appendChild(chip);
      });
    }

    async function uploadFiles(files) {
      var picked = Array.prototype.slice.call(files || []);
      if (!picked.length) return;
      if (state.uploads.length + picked.length > 5) {
        setComposerHint('Send no more than five files.', true);
        return;
      }
      state.uploading = true;
      setComposerHint('Uploading…', false);
      try {
        for (var i = 0; i < picked.length; i += 1) {
          var file = picked[i];
          var isImage = /^image\//i.test(file.type || '');
          var uploadUrl = '/api/media?kind=' + encodeURIComponent(isImage ? 'message' : 'file');
          if (!isImage) uploadUrl += '&name=' + encodeURIComponent(file.name || 'file');
          var response;
          try {
            response = await fetch(uploadUrl, {
              method: 'POST',
              headers: { 'Content-Type': file.type || 'application/octet-stream' },
              body: file,
              credentials: 'same-origin',
            });
          } catch (networkError) {
            var offline = new Error('Could not reach the server.');
            offline.status = 0;
            throw offline;
          }
          var text = await response.text();
          var data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch (parseError) {
              data = null;
            }
          }
          if (!response.ok) {
            var failure = new Error((data && (data.error || data.message)) || 'Upload failed (' + response.status + ').');
            failure.status = response.status;
            throw failure;
          }
          var media = (data && data.media) || {};
          if (!media.id) throw new Error('Upload failed.');
          var mime = String(media.mime || file.type || '');
          var kind = mime.indexOf('image/') === 0 ? 'image' : mime.indexOf('video/') === 0 ? 'video' : mime.indexOf('audio/') === 0 ? 'audio' : 'file';
          state.uploads.push({
            id: media.id,
            url: media.url || '/api/media/' + media.id,
            name: media.name || file.name || 'file',
            size: media.size || file.size || 0,
            type: kind,
          });
        }
        setComposerHint('', false);
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        setComposerHint(error.message || 'Could not upload the file.', true);
      } finally {
        state.uploading = false;
        renderUploads();
        var fileInput = $('[data-composer-file]');
        if (fileInput) fileInput.value = '';
      }
    }

    function applyTheme(theme) {
      var allowed = ['midnight', 'space', 'aurora', 'sunset', 'ocean', 'ember', 'forest', 'candy', 'mono', 'glass'];
      var value = allowed.indexOf(theme) === -1 ? 'midnight' : theme;
      document.body.setAttribute('data-theme', value);
      try {
        window.localStorage.setItem('cove-theme', value);
      } catch (storageError) {
        /* storage is optional */
      }
    }

    async function loadDms() {
      try {
        var data = await api('/api/dms');
        state.dms = Array.isArray(data.dms) ? data.dms : [];
        state.dms.forEach(function (entry) {
          if (!entry.dm) return;
          if (entry.dm.peer) rememberUser(entry.dm.peer);
          if (Array.isArray(entry.dm.members)) entry.dm.members.forEach(rememberUser);
        });
        state.dmsLoaded = true;
        renderChannels();
        return true;
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return false;
        }
        state.dmsLoaded = true;
        showNotice(error.message || 'Could not load conversations.');
        renderChannels();
        return false;
      }
    }

    async function loadFriends() {
      try {
        var results = await Promise.all([api('/api/friends'), api('/api/blocks')]);
        var data = results[0] || {};
        var blocks = results[1] || {};
        state.friends = {
          friends: Array.isArray(data.friends) ? data.friends : [],
          incoming: Array.isArray(data.incoming) ? data.incoming : [],
          outgoing: Array.isArray(data.outgoing) ? data.outgoing : [],
        };
        state.blocks = Array.isArray(blocks.blocked) ? blocks.blocked : [];
        state.friends.friends.forEach(rememberUser);
        state.friends.incoming.forEach(function (item) {
          if (item && item.user) rememberUser(item.user);
        });
        state.friends.outgoing.forEach(function (item) {
          if (item && item.user) rememberUser(item.user);
        });
        state.friendsLoaded = true;
        renderChannels();
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        state.friendsLoaded = true;
        showNotice(error.message || 'Could not load friends.');
        renderChannels();
      }
    }

    function markDmRead(dmId) {
      if (!dmId) return;
      var entry = findDmEntry(dmId);
      if (entry) {
        entry.unread = 0;
        entry.dm.lastReadAt = Date.now();
      }
      api('/api/dms/' + encodeURIComponent(dmId) + '/read', { method: 'POST', body: {} }).catch(function () {});
      renderChannels();
    }

    async function loadDmMessages(dmId) {
      try {
        var data = await api('/api/dms/' + encodeURIComponent(dmId) + '/messages?limit=50');
        if (state.activeDmId !== dmId) return;
        state.dmMessages = Array.isArray(data.messages) ? data.messages : [];
        state.dmLoaded[dmId] = true;
        state.dmMessages.forEach(function (message) {
          if (message && message.author) rememberAuthor(message.author);
        });
        renderChatHeader();
        renderMessages();
        renderComposer();
        markDmRead(dmId);
        scrollToBottom();
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        showNotice(error.message || 'Could not load messages.');
        renderMessages();
      }
    }

    function upsertDmMessage(message, scroll) {
      if (!message || !message.id) return;
      if (message.author) rememberAuthor(message.author);
      var index = -1;
      for (var i = 0; i < state.dmMessages.length; i += 1) {
        if (state.dmMessages[i].id === message.id) {
          index = i;
          break;
        }
      }
      if (index >= 0) {
        var merged = {};
        Object.keys(state.dmMessages[index]).forEach(function (key) {
          merged[key] = state.dmMessages[index][key];
        });
        Object.keys(message).forEach(function (key) {
          merged[key] = message[key];
        });
        state.dmMessages[index] = merged;
      } else {
        state.dmMessages.push(message);
      }
      if (message.dmId) {
        var entry = findDmEntry(message.dmId);
        if (entry) entry.dm.lastMessage = message;
      }
      renderMessages();
      if (scroll) scrollToBottom();
    }

    function showGuildView() {
      state.view = 'guild';
      if (state.activeChannelId) history.replaceState(null, '', '/app?channel=' + encodeURIComponent(state.activeChannelId));
      else history.replaceState(null, '', '/app');
      renderAll();
      var channel = activeChannel();
      if (channel && (channel.type === 'text' || channel.type === 'forum')) loadMessages(channel.id);
    }

    function showFriendsView() {
      state.view = 'friends';
      history.replaceState(null, '', '/app?view=friends');
      renderAll();
      if (!state.friendsLoaded) loadFriends();
    }

    async function showDmsView() {
      state.view = 'dms';
      history.replaceState(null, '', '/app?view=dms');
      renderAll();
      if (!state.dmsLoaded) await loadDms();
      if (state.view !== 'dms') return;
      if (state.activeDmId && findDmEntry(state.activeDmId)) {
        openDm(state.activeDmId, false);
        return;
      }
      var firstAccepted = null;
      for (var i = 0; i < state.dms.length; i += 1) {
        if (state.dms[i].dm && state.dms[i].dm.requestState !== 'pending') {
          firstAccepted = state.dms[i];
          break;
        }
      }
      if (firstAccepted) openDm(firstAccepted.dm.id, false);
      else renderAll();
    }

    function openDm(dmId, updateHistory) {
      var entry = findDmEntry(dmId);
      if (!entry) {
        loadDms().then(function () {
          if (findDmEntry(dmId)) openDm(dmId, updateHistory);
        });
        return;
      }
      state.view = 'dms';
      state.activeDmId = dmId;
      state.dmMessages = [];
      state.dmLoaded[dmId] = false;
      if (updateHistory !== false) history.replaceState(null, '', '/app?dm=' + encodeURIComponent(dmId));
      setComposerHint('', false);
      renderAll();
      loadDmMessages(dmId);
    }

    async function openDmWithUser(userId) {
      if (!userId) return;
      try {
        var payload = await api('/api/dms', { method: 'POST', body: { userId: userId } });
        state.dmsLoaded = true;
        var entry = rememberDmPayload(payload, payload && payload.dm && payload.dm.id);
        if (entry && entry.dm && entry.dm.id) openDm(entry.dm.id);
        else loadDms();
      } catch (error) {
        showNotice(error.message || 'Could not open that conversation.');
      }
    }

    async function acceptDm(dmId) {
      if (!dmId) return;
      try {
        var payload = await api('/api/dms/' + encodeURIComponent(dmId) + '/accept', { method: 'POST', body: {} });
        rememberDmPayload(payload, dmId);
        if (state.activeDmId === dmId) loadDmMessages(dmId);
        renderAll();
      } catch (error) {
        showNotice(error.message || 'Could not accept the request.');
      }
    }

    async function declineDm(dmId) {
      if (!dmId) return;
      try {
        await api('/api/dms/' + encodeURIComponent(dmId) + '/decline', { method: 'POST', body: {} });
        state.dms = state.dms.filter(function (entry) {
          return !(entry.dm && entry.dm.id === dmId);
        });
        if (state.activeDmId === dmId) {
          state.activeDmId = null;
          state.dmMessages = [];
        }
        renderAll();
      } catch (error) {
        showNotice(error.message || 'Could not decline the request.');
      }
    }

    async function runFriendSearch(query) {
      var text = String(query || '').trim();
      if (text.length < 2) {
        state.friendSearchResults = [];
        renderChannels();
        return;
      }
      try {
        var data = await api('/api/users/search?q=' + encodeURIComponent(text));
        state.friendSearchResults = Array.isArray(data.users) ? data.users : [];
        renderChannels();
      } catch (error) {
        showNotice(error.message || 'Could not search right now.');
      }
    }

    async function requestFriend(username) {
      if (!username) return;
      try {
        await api('/api/friends/request', { method: 'POST', body: { username: username } });
        showNotice('Friend request sent to ' + username + '.');
        state.friendSearchResults = null;
        await loadFriends();
      } catch (error) {
        showNotice(error.message || 'Could not send the friend request.');
      }
    }

    async function handleFriendAction(kind, userId) {
      if (!userId) return;
      try {
        if (kind === 'accept') {
          await api('/api/friends/accept', { method: 'POST', body: { userId: userId } });
          showNotice('Friend request accepted.');
        } else if (kind === 'decline') {
          await api('/api/friends/decline', { method: 'POST', body: { userId: userId } });
        } else if (kind === 'remove') {
          await api('/api/friends/' + encodeURIComponent(userId), { method: 'DELETE' });
          showNotice('Friend removed.');
        } else if (kind === 'unblock') {
          await api('/api/blocks/' + encodeURIComponent(userId), { method: 'DELETE' });
          showNotice('Person unblocked.');
        }
        await loadFriends();
      } catch (error) {
        showNotice(error.message || 'Could not update that person.');
      }
    }

    function showSettingsAlert(kind, message) {
      var box = $('[data-settings-alert]');
      if (!box) return;
      box.className = 'auth-alert ' + kind;
      box.textContent = message || '';
      box.hidden = !message;
    }

    function openSettings() {
      var modal = $('[data-settings-modal]');
      if (!modal) return;
      var user = state.user || {};
      var profile = $('[data-settings-profile]', modal);
      if (profile) {
        var custom = user.customStatus && typeof user.customStatus === 'object' ? user.customStatus : {};
        if (profile.elements.displayName) profile.elements.displayName.value = user.displayName || '';
        if (profile.elements.status) profile.elements.status.value = statusClass(user.status) === 'invisible' ? 'invisible' : statusClass(user.status) || 'online';
        if (profile.elements.accent) profile.elements.accent.value = user.accent || user.avatarColor || '#8b7cf6';
        if (profile.elements.bio) profile.elements.bio.value = user.bio || '';
        if (profile.elements.customStatusText) profile.elements.customStatusText.value = custom.text || '';
        if (profile.elements.customStatusEmoji) profile.elements.customStatusEmoji.value = custom.emoji || '';
      }
      var appearance = $('[data-settings-appearance]', modal);
      if (appearance && appearance.elements.theme) {
        appearance.elements.theme.value = (state.appearance && state.appearance.theme) || document.body.getAttribute('data-theme') || 'midnight';
      }
      showSettingsAlert('notice', '');
      modal.hidden = false;
    }

    function closeSettings() {
      var modal = $('[data-settings-modal]');
      if (modal) modal.hidden = true;
    }

    function signOut() {
      state.closed = true;
      api('/api/auth/logout', { method: 'POST' })
        .catch(function () {})
        .then(function () {
          window.location.href = '/login';
        });
    }

    function wireSettings() {
      var modal = $('[data-settings-modal]');
      if (!modal) return;
      var profileForm = $('[data-settings-profile]', modal);
      if (profileForm) {
        profileForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          var values = {};
          Array.prototype.forEach.call(profileForm.elements, function (field) {
            if (field.name) values[field.name] = field.value;
          });
          try {
            var result = await api('/api/me', {
              method: 'PATCH',
              body: {
                displayName: values.displayName || '',
                status: values.status || 'online',
                accent: values.accent || '',
                bio: values.bio || '',
                customStatusText: values.customStatusText || '',
                customStatusEmoji: values.customStatusEmoji || '',
              },
            });
            if (result && result.user) {
              state.user = result.user;
              rememberUser(result.user);
              state.guilds.forEach(function (guild) {
                (guild.members || []).forEach(function (member) {
                  if (member.id === state.user.id) {
                    Object.keys(result.user).forEach(function (key) {
                      member[key] = result.user[key];
                    });
                  }
                });
              });
              renderAll();
            }
            showSettingsAlert('notice', 'Profile saved.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not save the profile.');
          }
        });
      }
      var passwordForm = $('[data-settings-password]', modal);
      if (passwordForm) {
        passwordForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          var values = {};
          Array.prototype.forEach.call(passwordForm.elements, function (field) {
            if (field.name) values[field.name] = field.value;
          });
          var body = {
            currentPassword: values.currentPassword || '',
            newPassword: values.newPassword || '',
          };
          if (values.code) body.code = values.code;
          try {
            await api('/api/me/password', { method: 'POST', body: body });
            passwordForm.reset();
            showSettingsAlert('notice', 'Password changed.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not change the password.');
          }
        });
      }
      var appearanceForm = $('[data-settings-appearance]', modal);
      if (appearanceForm) {
        appearanceForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          var theme = appearanceForm.elements.theme ? appearanceForm.elements.theme.value : 'midnight';
          try {
            var result = await api('/api/account/appearance', {
              method: 'PUT',
              body: { appearance: { theme: theme, customUrl: '', dim: 38 } },
            });
            state.appearance = (result && result.appearance) || { theme: theme, customUrl: '', dim: 38 };
            applyTheme(state.appearance.theme || theme);
            showSettingsAlert('notice', 'Theme saved.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not save the theme.');
          }
        });
      }
    }

    function renderAll() {
      renderGuildRail();
      renderChannels();
      renderChatHeader();
      renderMessages();
      renderMembers();
      renderUser();
      renderComposer();
      renderUploads();
    }

    function updateMemberStatus(userId, status) {
      if (!userId || !status) return;
      if (state.usersById[userId]) state.usersById[userId].status = status;
      var changed = false;
      state.guilds.forEach(function (guild) {
        (guild.members || []).forEach(function (member) {
          if (member.id === userId) {
            member.status = status;
            if (guild.id === state.activeGuildId) changed = true;
          }
        });
      });
      if (state.user && state.user.id === userId) {
        state.user.status = status;
        renderUser();
      }
      if (changed) renderMembers();
    }

    function markRead(channelId) {
      if (!channelId) return;
      var at = Date.now();
      state.readState[channelId] = at;
      api('/api/channels/' + encodeURIComponent(channelId) + '/read', {
        method: 'POST',
        body: { at: at },
      }).catch(function () {});
      renderGuildRail();
      renderChannels();
    }

    async function loadMessages(channelId) {
      try {
        var page = await api('/api/channels/' + encodeURIComponent(channelId) + '/messages?limit=50');
        if (state.activeChannelId !== channelId) return;
        state.messages = Array.isArray(page.messages) ? page.messages : [];
        state.flags = {
          canSend: page.canSend !== false,
          canCreatePolls: page.canCreatePolls === true,
          canPin: page.canPin === true,
          canManageMessages: page.canManageMessages === true,
        };
        renderChatHeader();
        renderMessages();
        renderComposer();
        markRead(channelId);
        scrollToBottom();
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        showNotice(error.message || 'Could not load messages.');
        renderMessages();
      }
    }

    function upsertMessage(message, scroll) {
      if (!message || !message.id) return;
      if (message.channelId === state.activeChannelId) {
        var index = -1;
        for (var i = 0; i < state.messages.length; i += 1) {
          if (state.messages[i].id === message.id) {
            index = i;
            break;
          }
        }
        if (index >= 0) {
          var merged = {};
          Object.keys(state.messages[index]).forEach(function (key) {
            merged[key] = state.messages[index][key];
          });
          Object.keys(message).forEach(function (key) {
            merged[key] = message[key];
          });
          state.messages[index] = merged;
        } else {
          state.messages.push(message);
        }
        renderMessages();
        if (scroll) scrollToBottom();
      }
      if (message.channelId) {
        var at = Number(message.createdAt || 0);
        if (at > Number(state.channelMeta[message.channelId] || 0)) {
          state.channelMeta[message.channelId] = at;
        }
        renderGuildRail();
        renderChannels();
      }
    }

    function removeMessage(messageId, channelId) {
      if (channelId && channelId === state.activeChannelId) {
        state.messages = state.messages.filter(function (message) {
          return message.id !== messageId;
        });
        renderMessages();
      }
    }

    function pickInitialTarget() {
      var params = new URLSearchParams(window.location.search);
      var wantedChannel = params.get('channel');
      var wantedGuild = params.get('guild');
      var guilds = state.guilds || [];
      var target = null;
      if (wantedChannel) target = findChannel(wantedChannel);
      var initial = state.initialMessages;
      if (!target && initial && initial.channelId) target = findChannel(initial.channelId);
      if (!target && wantedGuild) {
        for (var i = 0; i < guilds.length; i += 1) {
          if (guilds[i].id !== wantedGuild) continue;
          var channels = (guilds[i].channels || []).filter(function (channel) {
            return channel.type !== 'category';
          });
          var text = channels.filter(function (channel) {
            return channel.type === 'text' || channel.type === 'forum';
          })[0];
          if (text) target = { guild: guilds[i], channel: text };
          else if (channels[0]) target = { guild: guilds[i], channel: channels[0] };
          break;
        }
      }
      if (!target && guilds.length) {
        var first = null;
        for (var g = 0; g < guilds.length && !first; g += 1) {
          var list = (guilds[g].channels || []).filter(function (channel) {
            return channel.type === 'text' || channel.type === 'forum';
          });
          if (list.length) first = { guild: guilds[g], channel: list[0] };
        }
        if (!first) {
          for (var h = 0; h < guilds.length && !first; h += 1) {
            var all = (guilds[h].channels || []).filter(function (channel) {
              return channel.type !== 'category';
            });
            if (all.length) first = { guild: guilds[h], channel: all[0] };
          }
        }
        target = first;
      }
      if (target) {
        state.activeGuildId = target.guild.id;
        state.activeChannelId = target.channel.id;
        if (
          initial &&
          initial.channelId === target.channel.id &&
          Array.isArray(initial.messages)
        ) {
          state.messages = initial.messages;
          state.flags = {
            canSend: initial.canSend !== false,
            canCreatePolls: initial.canCreatePolls === true,
            canPin: initial.canPin === true,
            canManageMessages: initial.canManageMessages === true,
          };
          return { loaded: true };
        }
        return { loaded: false };
      }
      state.activeGuildId = wantedGuild && guilds.some(function (guild) {
        return guild.id === wantedGuild;
      })
        ? wantedGuild
        : guilds[0]
          ? guilds[0].id
          : null;
      state.activeChannelId = null;
      return { loaded: true };
    }

    function selectChannel(channelId) {
      var found = findChannel(channelId);
      if (!found) return;
      state.activeGuildId = found.guild.id;
      state.activeChannelId = channelId;
      state.messages = [];
      state.flags = {};
      history.replaceState(null, '', '/app?channel=' + encodeURIComponent(channelId));
      setComposerHint('');
      renderAll();
      if (found.channel.type === 'text' || found.channel.type === 'forum') {
        loadMessages(channelId);
      } else {
        markRead(channelId);
      }
    }

    function selectGuild(guildId) {
      var guild = null;
      for (var i = 0; i < state.guilds.length; i += 1) {
        if (state.guilds[i].id === guildId) guild = state.guilds[i];
      }
      if (!guild) return;
      var channels = (guild.channels || []).filter(function (channel) {
        return channel.type !== 'category';
      });
      var preferred = channels.filter(function (channel) {
        return channel.type === 'text' || channel.type === 'forum';
      })[0] || channels[0];
      if (preferred) {
        selectChannel(preferred.id);
      } else {
        state.activeGuildId = guildId;
        state.activeChannelId = null;
        state.messages = [];
        history.replaceState(null, '', '/app?guild=' + encodeURIComponent(guildId));
        renderAll();
      }
    }

    function showTyping(name) {
      setComposerHint(name + ' is typing…');
      if (state.typingHideTimer) clearTimeout(state.typingHideTimer);
      state.typingHideTimer = setTimeout(function () {
        if (!state.typingTimer) setComposerHint('');
      }, 4000);
    }

    function handleSocketEvent(data) {
      if (!data || typeof data !== 'object') return;
      if (data.type === 'ready') {
        setConnection('online');
        if (Array.isArray(data.presences)) {
          data.presences.forEach(function (entry) {
            updateMemberStatus(entry.userId, entry.status || 'online');
          });
        }
        return;
      }
      if (data.type === 'presence') {
        updateMemberStatus(data.userId, data.status);
        return;
      }
      if (data.type === 'message:create') {
        if (data.author) rememberAuthor(data.author);
        if (data.message) upsertMessage(data.message, true);
        return;
      }
      if (data.type === 'message:update') {
        if (data.message) upsertMessage(data.message, false);
        return;
      }
      if (data.type === 'message:delete') {
        removeMessage(data.messageId, data.channelId);
        if (data.channelId && data.latestAt !== undefined) {
          state.channelMeta[data.channelId] = data.latestAt;
        }
        return;
      }
      if (data.type === 'message:pin') {
        state.messages.forEach(function (message) {
          if (
            message.id === data.messageId &&
            (!data.channelId || data.channelId === state.activeChannelId)
          ) {
            message.pinned = !!data.pinned;
          }
        });
        renderMessages();
        return;
      }
      if (data.type === 'typing') {
        if (
          data.channelId === state.activeChannelId &&
          state.user &&
          data.userId !== state.user.id
        ) {
          showTyping(data.displayName || 'Someone');
        }
        return;
      }
      if (data.type === 'user:update') {
        if (data.user && state.user && data.user.id === state.user.id) {
          state.user = data.user;
          rememberUser(data.user);
          renderUser();
        }
        return;
      }
      if (data.type === 'dm:create') {
        if (data.author) rememberAuthor(data.author);
        if (data.dm && data.dmId) {
          rememberDmPayload({ dm: data.dm, unread: data.unread }, data.dmId);
          renderChannels();
          renderChatHeader();
          renderComposer();
        }
        if (data.request) {
          showNotice((data.author ? memberLabel(data.author) : 'Someone') + ' sent you a message request.');
        }
        if (data.dmId === state.activeDmId && state.view === 'dms') {
          if (data.message) upsertDmMessage(data.message, true);
          markDmRead(state.activeDmId);
        } else if (data.dmId && !findDmEntry(data.dmId)) {
          loadDms();
        }
        return;
      }
      if (data.type === 'dm:change') {
        if (data.dm && data.dmId) {
          rememberDmPayload({ dm: data.dm, unread: data.unread }, data.dmId);
          if (state.activeDmId === data.dmId && state.view === 'dms') renderAll();
          else renderChannels();
        }
        return;
      }
      if (data.type === 'dm:update') {
        if (data.message) {
          upsertDmMessage(data.message, false);
          if (data.dmId) {
            var updatedEntry = findDmEntry(data.dmId);
            if (updatedEntry) updatedEntry.dm.lastMessage = data.message;
          }
          renderChannels();
        }
        return;
      }
      if (data.type === 'dm:delete') {
        if (data.dmId === state.activeDmId && state.view === 'dms') {
          state.dmMessages = state.dmMessages.filter(function (message) {
            return message.id !== data.messageId;
          });
          renderMessages();
        }
        var deletedEntry = data.dmId ? findDmEntry(data.dmId) : null;
        if (deletedEntry && data.unread !== undefined) deletedEntry.unread = data.unread;
        if (deletedEntry && deletedEntry.dm.lastMessage && deletedEntry.dm.lastMessage.id === data.messageId) {
          deletedEntry.dm.lastMessage = null;
        }
        renderChannels();
        return;
      }
      if (data.type === 'dm:read') {
        if (data.dmId) {
          var readEntry = findDmEntry(data.dmId);
          if (readEntry) {
            readEntry.unread = 0;
            renderChannels();
          }
        }
        return;
      }
      if (data.type === 'dm:typing') {
        if (
          data.dmId === state.activeDmId &&
          state.view === 'dms' &&
          state.user &&
          data.userId !== state.user.id
        ) {
          if (data.stop) setComposerHint('');
          else showTyping(data.displayName || 'Someone');
        }
        return;
      }
      if (data.type === 'ping') {
        sendHeartbeat();
      }
    }

    function sendHeartbeat() {
      if (state.socket && state.socket.readyState === 1) {
        try {
          state.socket.send(JSON.stringify({ type: 'heartbeat' }));
        } catch (error) {
          /* socket is closing */
        }
      }
    }

    function connectSocket() {
      if (state.closed) return;
      if (state.socket && (state.socket.readyState === 0 || state.socket.readyState === 1)) return;
      setConnection('connecting');
      var protocol = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
      var socket;
      try {
        socket = new WebSocket(protocol + window.location.host + '/ws');
      } catch (error) {
        setConnection('offline');
        return;
      }
      state.socket = socket;
      socket.addEventListener('open', function () {
        /* The server sends `ready` once the socket is registered. */
      });
      socket.addEventListener('message', function (event) {
        var data;
        try {
          data = JSON.parse(event.data);
        } catch (error) {
          return;
        }
        handleSocketEvent(data);
      });
      socket.addEventListener('close', function (event) {
        if (state.socket === socket) state.socket = null;
        if (event.code === 4401) {
          window.location.href = '/login';
          return;
        }
        setConnection('offline');
        if (state.closed) return;
        if (event.code === 4403) {
          showNotice('The server refused the realtime connection.');
          return;
        }
        if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
        state.reconnectTimer = setTimeout(connectSocket, 3000);
      });
      socket.addEventListener('error', function () {
        setConnection('offline');
      });
    }

    async function sendMessage(event) {
      event.preventDefault();
      var input = $('[data-composer-input]');
      if (!input) return;
      if (state.uploading) {
        setComposerHint('Wait for the upload to finish.', true);
        return;
      }
      var content = input.value;
      var mediaIds = state.uploads.map(function (item) {
        return item.id;
      });
      if (state.view === 'dms') {
        if (!state.activeDmId) {
          setComposerHint('Pick a conversation to start typing.', true);
          return;
        }
        if (!content.trim() && !mediaIds.length) return;
        setComposerHint('Sending…', false);
        try {
          var dmResult = await api('/api/dms/' + encodeURIComponent(state.activeDmId) + '/messages', {
            method: 'POST',
            body: { content: content, mediaIds: mediaIds },
          });
          input.value = '';
          state.uploads = [];
          renderUploads();
          setComposerHint('');
          if (dmResult && dmResult.message) upsertDmMessage(dmResult.message, true);
        } catch (error) {
          if (error.status === 401) {
            window.location.href = '/login';
            return;
          }
          setComposerHint(error.message || 'Could not send the message.', true);
        }
        return;
      }
      if (state.view !== 'guild' || !state.activeChannelId) {
        setComposerHint('Pick a text channel to send a message.', true);
        return;
      }
      var channel = activeChannel();
      if (!channel || (channel.type !== 'text' && channel.type !== 'forum')) {
        setComposerHint('You can only send messages in text or forum channels.', true);
        return;
      }
      if (!content.trim() && !mediaIds.length) return;
      setComposerHint('Sending…', false);
      try {
        var body = { content: content };
        if (mediaIds.length) body.mediaIds = mediaIds;
        var result = await api('/api/channels/' + encodeURIComponent(channel.id) + '/messages', {
          method: 'POST',
          body: body,
        });
        input.value = '';
        state.uploads = [];
        renderUploads();
        setComposerHint('');
        if (result && result.message) upsertMessage(result.message, true);
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        setComposerHint(error.message || 'Could not send the message.', true);
      }
    }

    function wireEvents() {
      document.addEventListener('click', function (event) {
        var target = event.target;
        if (!target || !target.closest) return;
        var guildLink = target.closest('[data-guild-id]');
        if (guildLink && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
          event.preventDefault();
          selectGuild(guildLink.getAttribute('data-guild-id'));
          return;
        }
        var channelLink = target.closest('[data-channel-id]');
        if (channelLink && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
          event.preventDefault();
          selectChannel(channelLink.getAttribute('data-channel-id'));
          return;
        }
        var guildView = target.closest('[data-view-guild]');
        if (guildView && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
          event.preventDefault();
          showGuildView();
          return;
        }
        var dmsView = target.closest('[data-view-dms]');
        if (dmsView && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
          event.preventDefault();
          showDmsView();
          return;
        }
        var friendsView = target.closest('[data-view-friends]');
        if (friendsView && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
          event.preventDefault();
          showFriendsView();
          return;
        }
        var dmLink = target.closest('[data-dm-id]');
        if (dmLink && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
          event.preventDefault();
          openDm(dmLink.getAttribute('data-dm-id'));
          return;
        }
        var dmAccept = target.closest('[data-dm-accept]');
        if (dmAccept) {
          event.preventDefault();
          acceptDm(dmAccept.getAttribute('data-dm-accept'));
          return;
        }
        var dmDecline = target.closest('[data-dm-decline]');
        if (dmDecline) {
          event.preventDefault();
          declineDm(dmDecline.getAttribute('data-dm-decline'));
          return;
        }
        var dmOpenUser = target.closest('[data-dm-open-user]');
        if (dmOpenUser) {
          event.preventDefault();
          openDmWithUser(dmOpenUser.getAttribute('data-dm-open-user'));
          return;
        }
        var friendRequest = target.closest('[data-friend-request]');
        if (friendRequest) {
          event.preventDefault();
          requestFriend(friendRequest.getAttribute('data-friend-request'));
          return;
        }
        var friendAccept = target.closest('[data-friend-accept]');
        if (friendAccept) {
          event.preventDefault();
          handleFriendAction('accept', friendAccept.getAttribute('data-friend-accept'));
          return;
        }
        var friendDecline = target.closest('[data-friend-decline]');
        if (friendDecline) {
          event.preventDefault();
          handleFriendAction('decline', friendDecline.getAttribute('data-friend-decline'));
          return;
        }
        var friendRemove = target.closest('[data-friend-remove]');
        if (friendRemove) {
          event.preventDefault();
          handleFriendAction('remove', friendRemove.getAttribute('data-friend-remove'));
          return;
        }
        var unblock = target.closest('[data-unblock-user]');
        if (unblock) {
          event.preventDefault();
          handleFriendAction('unblock', unblock.getAttribute('data-unblock-user'));
          return;
        }
        var openSettingsButton = target.closest('[data-open-settings]');
        if (openSettingsButton) {
          event.preventDefault();
          openSettings();
          return;
        }
        var closeSettingsButton = target.closest('[data-close-settings]');
        if (closeSettingsButton) {
          event.preventDefault();
          closeSettings();
          return;
        }
        var settingsLogout = target.closest('[data-settings-logout]');
        if (settingsLogout) {
          event.preventDefault();
          signOut();
          return;
        }
        if (target.hasAttribute && target.hasAttribute('data-settings-modal')) {
          closeSettings();
          return;
        }
        var attachButton = target.closest('[data-attach-button]');
        if (attachButton) {
          event.preventDefault();
          var picker = $('[data-composer-file]');
          if (picker) picker.click();
          return;
        }
        var removeUpload = target.closest('[data-remove-upload]');
        if (removeUpload) {
          event.preventDefault();
          var uploadIndex = Number(removeUpload.getAttribute('data-remove-upload'));
          if (isFinite(uploadIndex) && uploadIndex >= 0 && uploadIndex < state.uploads.length) {
            state.uploads.splice(uploadIndex, 1);
            renderUploads();
          }
          return;
        }
        var toggle = target.closest('[data-members-toggle]');
        if (toggle) {
          document.body.classList.toggle('members-open');
          return;
        }
        var logout = target.closest('[data-logout]');
        if (logout) {
          event.preventDefault();
          signOut();
        }
      });

      var composer = $('[data-composer]');
      if (composer) {
        composer.addEventListener('submit', sendMessage);
        var fileInput = $('[data-composer-file]', composer);
        if (fileInput) {
          fileInput.addEventListener('change', function () {
            uploadFiles(fileInput.files);
          });
        }
        var input = $('[data-composer-input]', composer);
        if (input) {
          input.addEventListener('keydown', function (event) {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              if (composer.requestSubmit) composer.requestSubmit();
              else composer.dispatchEvent(new Event('submit', { cancelable: true }));
            }
          });
          input.addEventListener('input', function () {
            var now = Date.now();
            if (now - state.lastTypingAt < 4000) return;
            if (state.view === 'dms' && state.activeDmId) {
              state.lastTypingAt = now;
              api('/api/dms/' + encodeURIComponent(state.activeDmId) + '/typing', {
                method: 'POST',
                body: {},
              }).catch(function () {});
              return;
            }
            if (state.view !== 'guild' || !state.activeChannelId) return;
            state.lastTypingAt = now;
            api('/api/channels/' + encodeURIComponent(state.activeChannelId) + '/typing', {
              method: 'POST',
              body: {},
            }).catch(function () {});
          });
        }
      }

      window.addEventListener('pagehide', function () {
        state.closed = true;
        if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
        if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
        if (state.socket) {
          try {
            state.socket.close();
          } catch (error) {
            /* already closed */
          }
        }
      });
    }

    async function boot() {
      wireEvents();
      $all('[data-server-notice]').forEach(function (node) {
        if (node.parentNode) node.parentNode.removeChild(node);
      });
      var params = new URLSearchParams(window.location.search);
      var wantedChannel = params.get('channel');
      var bootPath = '/api/bootstrap';
      if (wantedChannel && /^[0-9a-fA-F-]{36}$/.test(wantedChannel)) {
        bootPath += '?channel=' + encodeURIComponent(wantedChannel);
      }
      var data;
      try {
        data = await api(bootPath);
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        showNotice(error.message || 'Could not load Cove.');
        renderAll();
        return;
      }
      state.user = data.user || null;
      rememberUser(state.user);
      state.guilds = Array.isArray(data.guilds) ? data.guilds : [];
      state.readState = data.readState && typeof data.readState === 'object' ? data.readState : {};
      state.channelMeta =
        data.channelMeta && typeof data.channelMeta === 'object' ? data.channelMeta : {};
      state.initialMessages = data.initialMessages || null;
      state.guilds.forEach(function (guild) {
        (guild.members || []).forEach(function (member) {
          state.membersById[member.id] = member;
          rememberUser(member);
        });
      });
      try {
        var storedTheme = window.localStorage.getItem('cove-theme');
        if (storedTheme) applyTheme(storedTheme);
      } catch (storageError) {
        /* storage is optional */
      }
      if (data.appearance && data.appearance.theme) {
        state.appearance = data.appearance;
        applyTheme(data.appearance.theme);
      }
      var bootParams = new URLSearchParams(window.location.search);
      var wantedDm = bootParams.get('dm');
      var wantedView = bootParams.get('view');
      var target = pickInitialTarget();
      if (wantedDm) {
        state.view = 'dms';
        state.activeDmId = wantedDm;
      } else if (wantedView === 'dms') {
        state.view = 'dms';
      } else if (wantedView === 'friends') {
        state.view = 'friends';
      }
      renderAll();
      if (state.view === 'dms') {
        await loadDms();
        if (state.activeDmId && findDmEntry(state.activeDmId)) {
          openDm(state.activeDmId, false);
        } else {
          var firstDm = null;
          for (var d = 0; d < state.dms.length; d += 1) {
            if (state.dms[d].dm && state.dms[d].dm.requestState !== 'pending') {
              firstDm = state.dms[d];
              break;
            }
          }
          if (firstDm) openDm(firstDm.dm.id, false);
          else {
            if (state.activeDmId && !findDmEntry(state.activeDmId)) state.activeDmId = null;
            renderAll();
          }
        }
      } else if (state.view === 'friends') {
        await loadFriends();
        renderAll();
      } else if (state.activeChannelId) {
        markRead(state.activeChannelId);
        if (!target.loaded) await loadMessages(state.activeChannelId);
        else scrollToBottom();
      }
      wireSettings();
      connectSocket();
      state.heartbeatTimer = setInterval(sendHeartbeat, 25000);
    }

    boot();
  }

  function start() {
    var body = document.body;
    if (!body) return;
    if (body.hasAttribute('data-auth-page')) {
      initAuth(body.getAttribute('data-auth-page'));
      return;
    }
    if (body.hasAttribute('data-cove-app')) initApp();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
