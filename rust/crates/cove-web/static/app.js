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
          showAuthAlert(
            alertBox,
            'notice',
            'Verify ' + (result.email || 'your email') + ' before signing in. Check your inbox for the code.',
          );
          return;
        }
        if (result && result.verify) {
          var notice = 'Check your email for a verification code, then sign in.';
          if (result.debugCode) notice += ' Local code: ' + result.debugCode;
          showAuthAlert(alertBox, 'notice', notice);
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
      rail.appendChild(home);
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

    function renderChannels() {
      var guild = activeGuild();
      var nameNode = $('[data-guild-name]');
      var metaNode = $('[data-guild-meta]');
      if (nameNode) nameNode.textContent = guild ? guild.name || 'Server' : 'Cove';
      var members = guild ? guild.members || [] : [];
      var humans = members.filter(function (member) {
        return !member.isBot;
      }).length;
      if (metaNode) metaNode.textContent = humans + ' member' + (humans === 1 ? '' : 's');
      var list = $('[data-channel-list]');
      if (!list) return;
      list.textContent = '';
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
        list.appendChild(row);
      });
    }

    function renderChatHeader() {
      var header = $('[data-chat-header]');
      if (!header) return;
      header.textContent = '';
      var channel = activeChannel();
      var title = el('div', 'chat-title');
      if (channel) {
        title.appendChild(el('span', 'channel-icon', channelIcon(channel.type)));
        title.lastChild.setAttribute('aria-hidden', 'true');
        title.appendChild(el('h2', '', channel.name || 'channel'));
        if (channel.topic) {
          title.appendChild(el('span', 'chat-topic', channel.topic));
        }
      } else {
        title.appendChild(el('h2', '', 'No channel selected'));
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
      var channel = activeChannel();
      if (!channel || (channel.type !== 'text' && channel.type !== 'forum')) {
        messageScroll.appendChild(
          emptyState(
            channel ? 'Channel preview' : 'Start the conversation',
            channel
              ? 'This channel type is not connected in this Rust web UI slice yet.'
              : 'Pick a text channel to read and send messages.',
          ),
        );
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
      var settings = el('a', 'icon-button', '⚙');
      settings.href = '/app';
      settings.title = 'Settings';
      settings.setAttribute('aria-label', 'Settings');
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
      var channel = activeChannel();
      var usable = channel && (channel.type === 'text' || channel.type === 'forum');
      input.disabled = !usable;
      var placeholder = usable ? 'Message #' + (channel.name || 'channel') : 'Pick a channel to start typing';
      input.placeholder = placeholder;
      input.setAttribute('aria-label', placeholder);
      if (!usable || state.flags.canSend === false) {
        panel.classList.add('disabled');
      } else {
        panel.classList.remove('disabled');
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
      if (!input || !state.activeChannelId) {
        setComposerHint('Pick a text channel to send a message.', true);
        return;
      }
      var channel = activeChannel();
      if (!channel || (channel.type !== 'text' && channel.type !== 'forum')) {
        setComposerHint('You can only send messages in text or forum channels.', true);
        return;
      }
      var content = input.value;
      if (!content.trim()) return;
      setComposerHint('Sending…', false);
      try {
        var result = await api('/api/channels/' + encodeURIComponent(channel.id) + '/messages', {
          method: 'POST',
          body: { content: content },
        });
        input.value = '';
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
        var toggle = target.closest('[data-members-toggle]');
        if (toggle) {
          document.body.classList.toggle('members-open');
          return;
        }
        var logout = target.closest('[data-logout]');
        if (logout) {
          event.preventDefault();
          state.closed = true;
          api('/api/auth/logout', { method: 'POST' })
            .catch(function () {})
            .then(function () {
              window.location.href = '/login';
            });
        }
      });

      var composer = $('[data-composer]');
      if (composer) {
        composer.addEventListener('submit', sendMessage);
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
            if (!state.activeChannelId) return;
            var now = Date.now();
            if (now - state.lastTypingAt < 4000) return;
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
      var target = pickInitialTarget();
      renderAll();
      if (state.activeChannelId) {
        markRead(state.activeChannelId);
        if (!target.loaded) await loadMessages(state.activeChannelId);
        else scrollToBottom();
      }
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
