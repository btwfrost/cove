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
    var text = typeof value === 'string' ? value.trim() : '';
    if (!text || /[\u0000-\u001f\u007f\\]/.test(text)) return '#';
    try {
      var url = new URL(text, window.location.origin);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return '#';
      if (url.origin !== window.location.origin) return '#';
      return url.pathname + url.search + url.hash;
    } catch (error) {
      return '#';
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
    return data || {};
  }

  /* ---------- Auth pages ---------- */

  function showAuthAlert(alertBox, kind, message) {
    alertBox.className = 'auth-alert ' + kind;
    alertBox.textContent = message;
    alertBox.hidden = false;
  }

  function safeNext(value) {
    var next = typeof value === 'string' ? value : '';
    if (!next || /[\u0000-\u001f\u007f\\]/.test(next)) return '';
    try {
      var url = new URL(next, window.location.origin);
      if (url.origin !== window.location.origin) return '';
      if (url.pathname.charAt(0) !== '/') return '';
      return url.pathname + url.search + url.hash;
    } catch (error) {
      return '';
    }
  }

  function currentNext() {
    return safeNext(new URLSearchParams(window.location.search).get('next'));
  }

  function nextTarget() {
    return currentNext() || '/app';
  }

  function keepNextOnAuthLinks() {
    var next = currentNext();
    if (!next) return;
    $all('a[href]').forEach(function (link) {
      var href = link.getAttribute('href');
      if (
        !href ||
        href.charAt(0) !== '/' ||
        href.charAt(1) === '/' ||
        href.indexOf('\\') !== -1
      ) {
        return;
      }
      var url;
      try {
        url = new URL(href, window.location.origin);
      } catch (error) {
        return;
      }
      if (url.origin !== window.location.origin) return;
      if (!url.searchParams.get('next')) url.searchParams.set('next', next);
      link.setAttribute('href', url.pathname + url.search + url.hash);
    });
  }

  function initAuth(mode) {
    var form = $('[data-auth-form]');
    if (!form) return;
    keepNextOnAuthLinks();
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
            window.location.href = nextTarget();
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
            window.location.href = nextTarget();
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
        var authNext = currentNext();
        if (result && result.verifyEmail) {
          var verifyName = encodeURIComponent(result.username || values.username || '');
          var verifyEmailUrl = '/verify-email?username=' + verifyName;
          if (authNext) verifyEmailUrl += '&next=' + encodeURIComponent(authNext);
          window.location.href = verifyEmailUrl;
          return;
        }
        if (result && result.verify) {
          var verifyUrl = '/verify-email?username=' + encodeURIComponent(values.username || '');
          if (result.debugCode) verifyUrl += '&code=' + encodeURIComponent(result.debugCode);
          if (authNext) verifyUrl += '&next=' + encodeURIComponent(authNext);
          window.location.href = verifyUrl;
          return;
        }
        if (result && (result.user || result.ok)) {
          window.location.href = nextTarget();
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
      dmCache: {},
      dmLoading: {},
      dmLoaded: {},
      dmErrors: {},
      dmWarmTimer: null,
      friends: { friends: [], incoming: [], outgoing: [] },
      friendsLoaded: false,
      friendSearchResults: null,
      blocks: [],
      uploads: [],
      uploading: false,
      appearance: null,
      settingsTab: 'profile',
      settingsRequest: 0,
      settingsPictureBusy: false,
      settingsDevices: null,
      settingsDevicesError: '',
      settingsDevicesBusy: false,
      settingsRecovery: null,
      settingsRecoveryError: '',
      settingsRecoveryCodes: null,
      settingsEmailNotice: '',
      settings2faSetup: null,
      settings2faBusy: false,
      settingsAppearanceBusy: false,
      settingsBackgroundBusy: false,
      settingsDeleteOpen: false,
      settingsDeleteBusy: false,
      settingsBilling: null,
      settingsBillingError: '',
      settingsBillingBusy: '',
      settingsBillingNotice: '',
      settingsBlocked: null,
      settingsBlockedError: '',
      settingsBlockedBusy: '',
      settingsConfig: null,
      settingsMic: { stream: null, ctx: null, frame: 0 },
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
      voice: null,
      voicePresence: {},
      pendingVoiceJoin: null,
      rtcConfig: null,
      remoteStreams: {},
      call: { incoming: null, active: false, dmId: null, roomId: null, ringTimer: null },
      missedCalls: {},
      editingMessage: null,
      savedIds: {},
      replyTarget: null,
      reactionPickerFor: null,
      forwardMessageId: null,
      forwardSearch: '',
      forwarding: null,
      forwardReturnFocus: null,
      reportTarget: null,
      reportReturnFocus: null,
      reportBusy: false,
      myReports: null,
      myReportsError: '',
      inboxTab: 'mentions',
      inboxMentions: null,
      inboxMentionsError: '',
      inboxMentionUnread: 0,
      inboxReplies: null,
      inboxReplyUnread: 0,
      inboxRequests: null,
      inboxRequestBusy: null,
      inboxReturnFocus: null,
      inboxLoadSeq: 0,
      serverSettingsTab: 'overview',
      serverSettingsReturnFocus: null,
      serverSettingsRoles: null,
      serverSettingsRolesError: '',
      serverSettingsBans: null,
      serverSettingsBansError: '',
      serverSettingsAudit: null,
      serverSettingsAuditError: '',
      serverSettingsEmojis: null,
      serverSettingsEmojisError: '',
      serverSettingsStickers: null,
      serverSettingsStickersError: '',
      serverSettingsSounds: null,
      serverSettingsSoundsError: '',
      serverSettingsOnboarding: null,
      serverSettingsOnboardingError: '',
      serverSettingsReview: null,
      serverSettingsReviewError: '',
      serverSettingsWelcome: null,
      serverSettingsWelcomeError: '',
      serverSettingsWebhooks: null,
      serverSettingsWebhooksError: '',
      serverSettingsWebhookUrl: '',
      serverSettingsEvents: null,
      serverSettingsEventsError: '',
      serverSettingsInvites: null,
      serverSettingsInvitesError: '',
      serverSettingsEmails: null,
      serverSettingsEmailsError: '',
      serverSettingsAutomod: null,
      serverSettingsAutomodError: '',
      serverSettingsMemberQuery: '',
      serverSettingsRoleEditing: null,
      serverSettingsBusy: false,
      serverRetentionDays: null,
      serverRetentionError: '',
      serverRetentionBusy: false,
      serverRetentionRequest: 0,
      channelSettingsChannelId: null,
      channelSettingsReturnFocus: null,
      channelSettingsBusy: false,
      channelSettingsRequest: 0,
      sidePanel: null,
      sidePanelError: '',
      pins: null,
      saved: null,
      searchQuery: '',
      searchResults: null,
      searchError: '',
      searchLoading: false,
      threadParentId: null,
      threadData: null,
      threadError: '',
      pendingJumpId: null,
      pendingJumpChannel: null,
      pendingJumpDm: null,
      pollBuilderOpen: false,
      pollQuestion: '',
      pollOptions: ['', ''],
      pollDuration: '24',
      pollError: '',
      pollBusy: false,
      dmInvites: [],
      hangouts: [],
      hangoutsLoaded: false,
      activeHangoutId: null,
      hangoutMessages: [],
      hangoutLoaded: {},
      hangoutCreateOpen: false,
      hangoutCreateName: '',
      hangoutCreateMembers: {},
      soundboard: { roomId: null, open: false, loading: false, sounds: [], error: null },
      onboardingGate: {
        open: false,
        guildId: null,
        lastRequired: false,
        data: null,
        dataGuildId: null,
        loading: false,
        error: '',
        busy: false,
        answers: {},
      },
      welcomeScreen: { guildId: null, userId: null, data: null, request: 0, dismissed: false, dismissedHere: {} },
      linkPreviews: {},
      linkPreviewPending: {},
      guildRefreshPending: {},
      chatLockClock: null,
      speaking: {},
    };

    var speakingAudio = { ctx: null, analysers: {}, sources: {}, timer: null };
    var voiceAudioHost = null;
    var voiceAudioPlayers = {};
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

    function ownGuildMember(guild) {
      if (!guild || !state.user || !state.user.id) return null;
      var members = guild.members || [];
      for (var i = 0; i < members.length; i += 1) {
        if (members[i] && members[i].id === state.user.id) return members[i];
      }
      return null;
    }

    function memberTimeoutActive(member) {
      return Boolean(member && member.timeoutUntil && Number(member.timeoutUntil) > Date.now());
    }

    function guildPostingLocked(guild) {
      if (!guild) return false;
      if (guild.screeningRequired) return true;
      return memberTimeoutActive(ownGuildMember(guild));
    }

    function refreshChatLockClock() {
      var previous = state.chatLockClock;
      var guild = state.view === 'guild' ? activeGuild() : null;
      var locked = Boolean(guild && guildPostingLocked(guild));
      if (locked === previous) return;
      state.chatLockClock = locked;
      renderComposer();
      renderChatLockBanner();
      if (previous === true && !locked) {
        var channel = activeChannel();
        if (
          state.view === 'guild' &&
          state.activeChannelId &&
          channel &&
          (channel.type === 'text' || channel.type === 'forum')
        ) {
          loadMessages(state.activeChannelId);
        }
      }
    }

    function memberHasPermission(guild, permission) {
      if (!guild || !state.user || !state.user.id) return false;
      var members = guild.members || [];
      for (var i = 0; i < members.length; i += 1) {
        var member = members[i];
        if (member && member.id === state.user.id) {
          return Array.isArray(member.permissions) && member.permissions.indexOf(permission) !== -1;
        }
      }
      return false;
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
      var dmButton = el('a', 'rail-home rail-dm' + (state.view === 'dms' ? ' active' : ''), '✉');
      dmButton.href = '/app?view=dms';
      dmButton.title = 'Direct messages';
      dmButton.setAttribute('aria-label', 'Direct messages');
      dmButton.setAttribute('data-view-dms', '');
      rail.appendChild(dmButton);
      var hangoutButton = el('a', 'rail-home rail-hangout' + (state.view === 'hangouts' ? ' active' : ''), '🎉');
      hangoutButton.href = '/app?view=hangouts';
      hangoutButton.title = 'Hangouts';
      hangoutButton.setAttribute('aria-label', 'Hangouts');
      hangoutButton.setAttribute('data-view-hangouts', '');
      rail.appendChild(hangoutButton);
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
        pill.appendChild(serverIconNode(guild, 'guild-fallback'));
        rail.appendChild(pill);
      });
      var addButton = el('button', 'rail-home rail-add', '+');
      addButton.type = 'button';
      addButton.title = 'Create or join a server';
      addButton.setAttribute('aria-label', 'Create or join a server');
      addButton.setAttribute('data-open-guild-modal', '');
      rail.appendChild(addButton);
    }

    function dmTitle(dm, currentUserId) {
      if (!dm) return 'Conversation';
      if (!dm.isGroup) return dm.peer ? memberLabel(dm.peer) : 'Direct message';
      var custom = dm.name ? String(dm.name).trim() : '';
      if (custom) return custom;
      var meId = currentUserId !== undefined ? currentUserId : state.user && state.user.id;
      var members = Array.isArray(dm.members) ? dm.members.filter(Boolean) : [];
      var others = members.filter(function (member) {
        return member.id !== meId;
      });
      var list = others.length ? others : members;
      return list.length
        ? list
            .map(function (member) {
              return memberLabel(member);
            })
            .join(', ')
        : 'Group';
    }

    function dmAvatarMember(dm, currentUserId) {
      if (!dm) return null;
      if (!dm.isGroup) return dm.peer || null;
      var meId = currentUserId !== undefined ? currentUserId : state.user && state.user.id;
      var members = Array.isArray(dm.members) ? dm.members.filter(Boolean) : [];
      for (var i = 0; i < members.length; i += 1) {
        if (members[i].id !== meId) return members[i];
      }
      return members[0] || dm.peer || null;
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

    function inboxUnreadChannels() {
      var rows = [];
      state.guilds.forEach(function (guild) {
        (guild.channels || []).forEach(function (channel) {
          if (!channel || (channel.type !== 'text' && channel.type !== 'forum')) return;
          if (channel.id === state.activeChannelId) return;
          var last = Number(state.channelMeta[channel.id] || 0);
          var read = Number(state.readState[channel.id] || 0);
          if (last <= read) return;
          rows.push({
            channelId: channel.id,
            channelName: channel.name || 'unnamed',
            guildId: guild.id,
            guildName: guild.name || 'Server',
            count: 1,
            at: last,
          });
        });
      });
      rows.sort(function (a, b) {
        return b.at - a.at;
      });
      return rows;
    }

    function inboxUnreadDms() {
      return state.dms.filter(function (entry) {
        return Boolean(entry && entry.dm && Number(entry.unread || 0) > 0);
      });
    }

    function inboxDirectUnreadDms() {
      return inboxUnreadDms().filter(function (entry) {
        return entry.dm.requestState !== 'pending';
      });
    }

    function inboxBadgeCount() {
      var friendRequests =
        state.friends && Array.isArray(state.friends.incoming) ? state.friends.incoming.length : 0;
      var dmRequests = 0;
      state.dms.forEach(function (entry) {
        if (
          entry &&
          entry.dm &&
          entry.dm.requestState === 'pending' &&
          entry.dm.requestedBy &&
          state.user &&
          entry.dm.requestedBy !== state.user.id
        ) {
          dmRequests += 1;
        }
      });
      return (
        inboxUnreadChannels().length + inboxDirectUnreadDms().length + friendRequests + dmRequests
      );
    }

    function renderInboxBadge() {
      var badge = $('[data-inbox-badge]');
      if (!badge) return;
      var count = inboxBadgeCount();
      if (count > 0) {
        badge.textContent = count > 99 ? '99+' : String(count);
        badge.hidden = false;
      } else {
        badge.textContent = '';
        badge.hidden = true;
      }
    }

    function syncSidebarTab() {
      renderInboxBadge();
      if (inboxModalOpen()) renderInbox();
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
      $all('[data-view-hangouts]').forEach(function (node) {
        node.classList.toggle('active', state.view === 'hangouts');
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
      if (state.dmInvites && state.dmInvites.length) {
        list.appendChild(el('div', 'channel-section-title', 'Group invites'));
        state.dmInvites.forEach(function (invite) {
          var inviteRow = el('div', 'dm-request-row dm-invite-row');
          var label = invite.groupName || 'Group';
          if (invite.inviter) label += ' · ' + memberLabel(invite.inviter);
          inviteRow.appendChild(el('span', 'dm-row-name', label));
          var actions = el('div', 'dm-invite-actions');
          var accept = el('button', 'button small', 'Join');
          accept.type = 'button';
          accept.setAttribute('data-dm-invite-accept', invite.id);
          var decline = el('button', 'button ghost small', 'Decline');
          decline.type = 'button';
          decline.setAttribute('data-dm-invite-decline', invite.id);
          actions.appendChild(accept);
          actions.appendChild(decline);
          inviteRow.appendChild(actions);
          list.appendChild(inviteRow);
        });
      }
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

    function findHangout(hangoutId) {
      for (var i = 0; i < state.hangouts.length; i += 1) {
        if (state.hangouts[i] && state.hangouts[i].id === hangoutId) return state.hangouts[i];
      }
      return null;
    }

    function activeHangout() {
      if (!state.activeHangoutId) return null;
      return findHangout(state.activeHangoutId);
    }

    async function loadHangouts() {
      try {
        var data = await api('/api/hangouts');
        state.hangouts = Array.isArray(data.hangouts) ? data.hangouts : [];
        state.hangoutsLoaded = true;
        state.hangouts.forEach(function (hangout) {
          (hangout.members || []).forEach(function (member) {
            rememberUser(member);
          });
        });
        renderChannels();
        renderChatHeader();
        renderMembers();
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        state.hangoutsLoaded = true;
        showNotice(error.message || 'Could not load hangouts.');
        renderChannels();
      }
    }

    function renderHangoutList(list) {
      var newButton = el('button', 'button small hangout-new', '＋ New hangout');
      newButton.type = 'button';
      newButton.setAttribute('data-hangout-new', '');
      list.appendChild(newButton);
      if (state.hangoutCreateOpen) {
        var form = el('form', 'hangout-create');
        form.setAttribute('data-hangout-create-form', '');
        var nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.maxLength = 60;
        nameInput.placeholder = 'Hangout name';
        nameInput.value = state.hangoutCreateName || '';
        nameInput.setAttribute('data-hangout-name', '');
        nameInput.setAttribute('aria-label', 'Hangout name');
        form.appendChild(nameInput);
        var friends = (state.friends && state.friends.friends) || [];
        if (!state.friendsLoaded) {
          form.appendChild(el('div', 'channel-empty', 'Loading friends…'));
        } else if (!friends.length) {
          form.appendChild(
            el('div', 'channel-empty', 'Add a friend first. A hangout needs 1 to 9 friends.'),
          );
        } else {
          var choices = el('div', 'hangout-friend-list');
          friends.forEach(function (user) {
            if (!user || !user.id) return;
            rememberUser(user);
            var label = el('label', 'hangout-friend');
            var box = document.createElement('input');
            box.type = 'checkbox';
            box.value = user.id;
            box.checked = !!state.hangoutCreateMembers[user.id];
            box.setAttribute('data-hangout-friend', '');
            label.appendChild(box);
            label.appendChild(el('span', '', memberLabel(user)));
            choices.appendChild(label);
          });
          form.appendChild(choices);
        }
        var actions = el('div', 'hangout-create-actions');
        var cancel = el('button', 'button ghost small', 'Cancel');
        cancel.type = 'button';
        cancel.setAttribute('data-hangout-cancel', '');
        var start = el('button', 'button small', 'Start');
        start.type = 'submit';
        start.setAttribute('data-hangout-create', '');
        actions.appendChild(cancel);
        actions.appendChild(start);
        form.appendChild(actions);
        list.appendChild(form);
      }
      if (!state.hangoutsLoaded) {
        list.appendChild(el('div', 'channel-empty', 'Loading hangouts…'));
        return;
      }
      if (!state.hangouts.length) {
        list.appendChild(
          el('div', 'channel-empty', 'No hangouts yet. Start one with your friends.'),
        );
        return;
      }
      state.hangouts.forEach(function (hangout) {
        if (!hangout || !hangout.id) return;
        var row = el(
          'a',
          'channel-row hangout-row' + (hangout.id === state.activeHangoutId ? ' active' : ''),
        );
        row.href = '/app?view=hangouts&hangout=' + encodeURIComponent(hangout.id);
        row.setAttribute('data-hangout-id', hangout.id);
        row.title = hangout.name || 'Hangout';
        row.appendChild(el('span', 'channel-icon', '🎉'));
        row.appendChild(el('span', 'channel-name', hangout.name || 'Hangout'));
        row.appendChild(el('span', 'voice-hint', (hangout.members || []).length + ' members'));
        list.appendChild(row);
      });
    }

    function showHangoutsView() {
      state.view = 'hangouts';
      if (state.activeHangoutId) {
        history.replaceState(
          null,
          '',
          '/app?view=hangouts&hangout=' + encodeURIComponent(state.activeHangoutId),
        );
      } else {
        history.replaceState(null, '', '/app?view=hangouts');
      }
      renderAll();
      var jobs = [];
      if (!state.hangoutsLoaded) jobs.push(loadHangouts());
      if (!state.friendsLoaded) jobs.push(loadFriends());
      if (jobs.length) {
        Promise.all(jobs).then(function () {
          if (state.view !== 'hangouts') return;
          if (state.activeHangoutId && findHangout(state.activeHangoutId)) {
            openHangout(state.activeHangoutId, false);
          } else {
            if (state.activeHangoutId) {
              state.activeHangoutId = null;
              history.replaceState(null, '', '/app?view=hangouts');
            }
            renderAll();
          }
        });
      }
    }

    async function loadHangoutMessages(hangoutId) {
      try {
        var data = await api('/api/hangouts/' + encodeURIComponent(hangoutId) + '/messages');
        if (state.activeHangoutId !== hangoutId) return;
        state.hangoutMessages = Array.isArray(data.messages) ? data.messages : [];
        state.hangoutLoaded[hangoutId] = true;
        state.hangoutMessages.forEach(function (message) {
          if (message && message.author) rememberAuthor(message.author);
        });
        renderMessages();
        renderMembers();
        renderComposer();
        scrollToBottom();
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        if (state.activeHangoutId === hangoutId) {
          state.hangoutLoaded[hangoutId] = true;
          showNotice(error.message || 'Could not load hangout messages.');
          renderMessages();
        }
      }
    }

    function openHangout(hangoutId, updateHistory) {
      if (!hangoutId) return;
      state.view = 'hangouts';
      state.activeHangoutId = hangoutId;
      state.sidePanel = null;
      state.replyTarget = null;
      state.hangoutMessages = [];
      delete state.hangoutLoaded[hangoutId];
      if (updateHistory !== false) {
        history.replaceState(
          null,
          '',
          '/app?view=hangouts&hangout=' + encodeURIComponent(hangoutId),
        );
      }
      setComposerHint('', false);
      renderAll();
      loadHangoutMessages(hangoutId);
    }

    function upsertHangoutMessage(message, scroll) {
      if (!message || !message.id) return;
      if (message.author) rememberAuthor(message.author);
      var index = -1;
      for (var i = 0; i < state.hangoutMessages.length; i += 1) {
        if (state.hangoutMessages[i].id === message.id) {
          index = i;
          break;
        }
      }
      if (index >= 0) {
        var merged = {};
        Object.keys(state.hangoutMessages[index]).forEach(function (key) {
          merged[key] = state.hangoutMessages[index][key];
        });
        Object.keys(message).forEach(function (key) {
          merged[key] = message[key];
        });
        state.hangoutMessages[index] = merged;
      } else {
        state.hangoutMessages.push(message);
      }
      if (state.view === 'hangouts' && state.activeHangoutId === message.hangoutId) {
        renderMessages();
        if (scroll) scrollToBottom();
      }
    }

    async function createHangout() {
      var members = [];
      Object.keys(state.hangoutCreateMembers).forEach(function (id) {
        if (state.hangoutCreateMembers[id]) members.push(id);
      });
      var nameNode = $('[data-hangout-name]');
      var name = String(nameNode ? nameNode.value : state.hangoutCreateName || '').trim() || 'Hangout';
      if (!members.length) {
        pushToast('Pick at least one friend for the hangout.', 'error');
        return;
      }
      if (members.length > 9) {
        pushToast('Pick 1 to 9 friends.', 'error');
        return;
      }
      try {
        var data = await api('/api/hangouts', {
          method: 'POST',
          body: { name: name, memberIds: members },
        });
        var hangout = data && data.hangout;
        if (!hangout || !hangout.id) throw new Error('Could not start the hangout.');
        (hangout.members || []).forEach(function (member) {
          rememberUser(member);
        });
        state.hangouts = [hangout].concat(
          state.hangouts.filter(function (entry) {
            return entry.id !== hangout.id;
          }),
        );
        state.hangoutsLoaded = true;
        state.hangoutCreateOpen = false;
        state.hangoutCreateName = '';
        state.hangoutCreateMembers = {};
        openHangout(hangout.id);
        pushToast('Hangout started.');
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        pushToast(error.message || 'Could not start the hangout.', 'error');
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
      if (state.view === 'hangouts') {
        if (nameNode) nameNode.textContent = 'Hangouts';
        if (metaNode) {
          metaNode.textContent =
            state.hangouts.length + ' hangout' + (state.hangouts.length === 1 ? '' : 's');
        }
        if (sectionTitle) sectionTitle.textContent = 'Your hangouts';
        renderHangoutList(list);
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
          var present = state.voicePresence[channel.id]
            ? Object.keys(state.voicePresence[channel.id]).length
            : 0;
          var live = !!(state.voice && state.voice.roomId === channel.id);
          var hintText = live
            ? 'connected'
            : present
              ? present + ' in ' + (channel.type === 'stage' ? 'stage' : 'voice')
              : channel.type === 'stage'
                ? 'stage'
                : 'voice';
          row.appendChild(el('span', live ? 'voice-hint live' : 'voice-hint', hintText));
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
      } else if (state.view === 'hangouts') {
        var hangout = activeHangout();
        title.appendChild(el('span', 'channel-icon', '🎉'));
        title.lastChild.setAttribute('aria-hidden', 'true');
        title.appendChild(el('h2', '', hangout ? hangout.name || 'Hangout' : 'Hangouts'));
        if (hangout) {
          var hangoutMembers = hangout.members || [];
          title.appendChild(
            el(
              'span',
              'chat-topic',
              'Hangout · ' + hangoutMembers.length + ' member' + (hangoutMembers.length === 1 ? '' : 's'),
            ),
          );
        }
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
            var presentCount = state.voicePresence[channel.id]
              ? Object.keys(state.voicePresence[channel.id]).length
              : 0;
            title.appendChild(
              el('span', 'chat-topic', presentCount ? presentCount + ' in this room' : 'No one is here yet'),
            );
          }
        } else {
          title.appendChild(el('h2', '', 'No channel selected'));
        }
      }
      header.appendChild(title);
      if (state.view === 'dms') {
        var dmEntry = activeDmEntry();
        var dmObj = dmEntry ? dmEntry.dm : null;
        if (dmObj) {
          var dmActions = el('div', 'dm-actions');
          var dmCallRoom = 'dm:' + dmObj.id;
          if (state.voice && state.voice.roomId === dmCallRoom) {
            var endCallBtn = el('button', 'button ghost small', 'Leave call');
            endCallBtn.type = 'button';
            endCallBtn.setAttribute('data-call-end', dmObj.id);
            dmActions.appendChild(endCallBtn);
          } else if (dmObj.requestState !== 'pending') {
            var callBtn = el('button', 'button small', dmObj.isGroup ? 'Group call' : 'Call');
            callBtn.type = 'button';
            callBtn.setAttribute('data-dm-call', dmObj.id);
            dmActions.appendChild(callBtn);
          }
          if (!dmObj.isGroup && dmObj.peer) {
            var reportPersonBtn = el('button', 'button ghost small', 'Report');
            reportPersonBtn.type = 'button';
            reportPersonBtn.setAttribute('data-dm-report', dmObj.id);
            reportPersonBtn.setAttribute('aria-label', 'Report this person');
            dmActions.appendChild(reportPersonBtn);
          }
          if (dmObj.isGroup) {
            var renameBtn = el('button', 'button ghost small', 'Rename');
            renameBtn.type = 'button';
            renameBtn.setAttribute('data-dm-rename', dmObj.id);
            dmActions.appendChild(renameBtn);
            var addBtn = el('button', 'button ghost small', 'Add member');
            addBtn.type = 'button';
            addBtn.setAttribute('data-dm-add-member', dmObj.id);
            dmActions.appendChild(addBtn);
            var inviteBtn = el('button', 'button ghost small', 'Invite');
            inviteBtn.type = 'button';
            inviteBtn.setAttribute('data-dm-invite', dmObj.id);
            dmActions.appendChild(inviteBtn);
            var linkBtn = el('button', 'button ghost small', 'Invite link');
            linkBtn.type = 'button';
            linkBtn.setAttribute('data-dm-invite-link', dmObj.id);
            dmActions.appendChild(linkBtn);
            var reportGroupBtn = el('button', 'button ghost small', 'Report');
            reportGroupBtn.type = 'button';
            reportGroupBtn.setAttribute('data-dm-report-group', dmObj.id);
            reportGroupBtn.setAttribute('aria-label', 'Report this group');
            dmActions.appendChild(reportGroupBtn);
          }
          if (dmActions.childNodes.length) header.appendChild(dmActions);
          if (dmObj.isGroup && Array.isArray(dmObj.members) && dmObj.members.length) {
            var chips = el('div', 'dm-member-chips');
            dmObj.members.forEach(function (member) {
              if (!member || !member.id) return;
              rememberUser(member);
              var chip = el('span', 'dm-member-chip');
              var isSelf = state.user && member.id === state.user.id;
              chip.appendChild(el('span', '', memberLabel(member) + (isSelf ? ' (you)' : '')));
              var removeBtn = el('button', '', '✕');
              removeBtn.type = 'button';
              removeBtn.title = isSelf ? 'Leave group' : 'Remove ' + memberLabel(member);
              removeBtn.setAttribute('aria-label', removeBtn.title);
              removeBtn.setAttribute('data-dm-remove-member', member.id);
              chip.appendChild(removeBtn);
              chips.appendChild(chip);
            });
            header.appendChild(chips);
          }
        }
      } else if (state.view === 'hangouts') {
        var currentHangout = activeHangout();
        if (currentHangout) {
          var hangoutRoomId = 'hangout:' + currentHangout.id;
          var inHangoutCall = state.voice && state.voice.roomId === hangoutRoomId;
          var hangoutCallBtn = el(
            'button',
            'button small' + (inHangoutCall ? ' ghost' : ''),
            inHangoutCall ? 'Leave call' : 'Call',
          );
          hangoutCallBtn.type = 'button';
          hangoutCallBtn.setAttribute(
            'data-voice-' + (inHangoutCall ? 'leave' : 'join'),
            hangoutRoomId,
          );
          header.appendChild(hangoutCallBtn);
          if (currentHangout.members && currentHangout.members.length) {
            var hangoutChips = el('div', 'dm-member-chips');
            currentHangout.members.forEach(function (member) {
              if (!member || !member.id) return;
              rememberUser(member);
              var chip = el('span', 'dm-member-chip');
              var isSelf = state.user && member.id === state.user.id;
              var ownerTag = member.id === currentHangout.ownerId ? ' · Owner' : '';
              chip.appendChild(
                el('span', '', memberLabel(member) + ownerTag + (isSelf ? ' (you)' : '')),
              );
              hangoutChips.appendChild(chip);
            });
            header.appendChild(hangoutChips);
          }
        }
      } else if (state.view === 'guild') {
        var activeCh = activeChannel();
        if (activeCh && (activeCh.type === 'voice' || activeCh.type === 'stage')) {
          var inThisRoom = state.voice && state.voice.roomId === activeCh.id;
          var voiceToggle = el(
            'button',
            'button small' + (inThisRoom ? ' ghost' : ''),
            inThisRoom
              ? 'Leave ' + (activeCh.type === 'stage' ? 'stage' : 'voice')
              : 'Join ' + (activeCh.type === 'stage' ? 'stage' : 'voice'),
          );
          voiceToggle.type = 'button';
          voiceToggle.setAttribute('data-voice-' + (inThisRoom ? 'leave' : 'join'), activeCh.id);
          header.appendChild(voiceToggle);
        }
        var channelSettingsButton = el('button', 'chat-channel-settings', 'Channel settings');
        channelSettingsButton.type = 'button';
        channelSettingsButton.setAttribute('data-open-channel-settings', '');
        channelSettingsButton.setAttribute('aria-haspopup', 'dialog');
        channelSettingsButton.setAttribute('aria-label', 'Channel settings');
        channelSettingsButton.hidden = !(
          activeCh &&
          activeCh.type === 'text' &&
          memberHasPermission(activeGuild(), 'manageChannels')
        );
        header.appendChild(channelSettingsButton);
      }
      header.appendChild(el('div', 'chat-spacer'));
      var addTool = function (kind, label, title) {
        var button = el('button', 'chat-tool-button' + (state.sidePanel === kind ? ' active' : ''), label);
        button.type = 'button';
        button.title = title;
        button.setAttribute('aria-label', title);
        button.setAttribute('aria-pressed', state.sidePanel === kind ? 'true' : 'false');
        button.setAttribute('data-open-panel', kind);
        header.appendChild(button);
      };
      if (state.view === 'guild') {
        var toolChannel = activeChannel();
        if (toolChannel && (toolChannel.type === 'text' || toolChannel.type === 'forum')) {
          addTool('search', 'Search', 'Search messages');
          if (toolChannel.type === 'text') addTool('pins', 'Pins', 'Pinned messages');
        }
        addTool('saved', 'Saved', 'Saved messages');
      } else if (state.view === 'dms' && activeDmEntry()) {
        addTool('search', 'Search', 'Search messages');
        addTool('saved', 'Saved', 'Saved messages');
      }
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
      var serverSettingsButton = $('[data-open-server-settings]');
      if (serverSettingsButton) {
        serverSettingsButton.hidden = !(state.view === 'guild' && activeGuild());
      }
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
      var kind = attachment.type || 'file';
      if (kind === 'image') {
        var picture = el('button', 'attachment image');
        picture.type = 'button';
        picture.title = 'Open the picture';
        picture.setAttribute('data-open-image', safeUrl(attachment.url));
        picture.setAttribute('data-image-name', attachment.name || 'Picture');
        picture.setAttribute('aria-label', 'Open the picture ' + (attachment.name || 'Picture'));
        var thumb = document.createElement('img');
        thumb.src = safeUrl(attachment.url);
        thumb.alt = attachment.name || 'Picture in the message';
        thumb.loading = 'lazy';
        picture.appendChild(thumb);
        return picture;
      }
      var link = el('a', 'attachment');
      link.href = safeUrl(attachment.url);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      var icon = kind === 'video' ? '🎬' : kind === 'audio' ? '🎵' : '📄';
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

    var QUICK_REACTIONS = ['👍', '🔥', '😂', '❤️', '🎉', '👀', '🙌', '✅'];
    var GIF_HOSTS = {
      'media.giphy.com': true,
      'media0.giphy.com': true,
      'media1.giphy.com': true,
      'media2.giphy.com': true,
      'media3.giphy.com': true,
      'media4.giphy.com': true,
      'i.giphy.com': true,
    };

    function firstLink(content) {
      var text = String(content || '');
      if (!text) return null;
      var pattern = /https?:\/\/[^\s<>"'`]+/gi;
      var matches = text.match(pattern) || [];
      for (var i = 0; i < matches.length; i += 1) {
        var candidate = matches[i].replace(/[),.;:!?\]]+$/g, '');
        if (candidate.charAt(candidate.length - 1) === ')' && candidate.indexOf('(') === -1) {
          candidate = candidate.slice(0, -1);
        }
        if (!candidate || candidate.length > 2048) continue;
        try {
          var parsed = new URL(candidate);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return parsed.toString();
          }
        } catch (error) {
          /* not a link after all */
        }
      }
      return null;
    }

    function gifLink(content) {
      var text = String(content || '').trim();
      if (!/^https:\/\/\S+$/.test(text)) return null;
      var parsed;
      try {
        parsed = new URL(text);
      } catch (error) {
        return null;
      }
      if (parsed.protocol !== 'https:') return null;
      if (!GIF_HOSTS[parsed.hostname.toLowerCase()]) return null;
      if (!/\.gif$/i.test(parsed.pathname)) return null;
      if (/["'<>]/.test(parsed.href)) return null;
      return parsed.href;
    }

    function loadLinkPreview(url) {
      if (Object.prototype.hasOwnProperty.call(state.linkPreviews, url)) {
        return Promise.resolve(state.linkPreviews[url]);
      }
      if (state.linkPreviewPending[url]) return state.linkPreviewPending[url];
      var task = api('/api/link-preview?url=' + encodeURIComponent(url))
        .then(function (data) {
          var preview = data && data.preview && typeof data.preview === 'object' ? data.preview : null;
          state.linkPreviews[url] = preview;
          return preview;
        })
        .catch(function () {
          state.linkPreviews[url] = null;
          return null;
        })
        .then(function (preview) {
          delete state.linkPreviewPending[url];
          return preview;
        });
      state.linkPreviewPending[url] = task;
      return task;
    }

    function linkPreviewHost(url) {
      try {
        return new URL(url).hostname.replace(/^www\./i, '');
      } catch (error) {
        return '';
      }
    }

    function appendLinkPreview(content, message) {
      if (message.pending || (message.poll && typeof message.poll === 'object')) return;
      var url = firstLink(message.content || '');
      if (!url || gifLink(message.content || '')) return;
      var mount = el('div', 'link-preview-mount');
      mount.setAttribute('data-link-preview-url', url);
      content.appendChild(mount);
      loadLinkPreview(url).then(function (preview) {
        if (!preview || !mount.isConnected) return;
        var link = el('a', 'link-preview');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer nofollow';
        link.setAttribute('data-link-preview', url);
        link.addEventListener('click', function (event) {
          event.stopPropagation();
        });
        var body = el('span', 'link-preview-body');
        var site = preview.siteName || linkPreviewHost(url);
        if (site) body.appendChild(el('span', 'link-preview-site', site));
        if (preview.title) body.appendChild(el('span', 'link-preview-title', preview.title));
        if (preview.description) {
          body.appendChild(el('span', 'link-preview-desc', preview.description));
        }
        link.appendChild(body);
        if (preview.imageUrl) {
          var image = document.createElement('img');
          image.src = '/api/link-preview/image?url=' + encodeURIComponent(preview.imageUrl);
          image.alt = '';
          image.loading = 'lazy';
          image.referrerPolicy = 'no-referrer';
          image.className = 'link-preview-image';
          image.addEventListener('error', function () {
            if (image.parentNode) image.parentNode.removeChild(image);
          });
          link.appendChild(image);
        }
        mount.textContent = '';
        mount.appendChild(link);
      });
    }

    function pollEndsLabel(poll) {
      if (poll.closed) return 'Poll closed';
      if (poll.expiresAt === null || poll.expiresAt === undefined) return 'No end time';
      var left = Number(poll.expiresAt) - Date.now();
      if (!isFinite(left) || left <= 0) return 'Poll closed';
      var minutes = Math.ceil(left / 60000);
      if (minutes < 60) return 'Ends in ' + minutes + ' min';
      var hours = Math.ceil(minutes / 60);
      if (hours < 48) return 'Ends in ' + hours + ' h';
      return 'Ends in ' + Math.ceil(hours / 24) + ' days';
    }

    function pollNode(poll, messageId, readOnly) {
      var card = el('div', 'poll-card');
      card.appendChild(el('div', 'poll-question', poll.question || 'Poll'));
      var closed = !!poll.closed || (poll.expiresAt != null && Number(poll.expiresAt) <= Date.now());
      var total = Number(poll.totalVotes || 0);
      var myVote = poll.myVote === null || poll.myVote === undefined ? null : Number(poll.myVote);
      var options = Array.isArray(poll.options) ? poll.options : [];
      options.forEach(function (option, index) {
        var votes = Number(option && option.votes ? option.votes : 0);
        var percent = total ? Math.round((votes / total) * 100) : 0;
        var mine = myVote === index;
        var button = el('button', 'poll-option' + (mine ? ' mine' : ''));
        button.type = 'button';
        button.disabled = !!readOnly || closed || !state.user;
        button.setAttribute('data-poll-vote', messageId);
        button.setAttribute('data-poll-index', String(index));
        button.setAttribute('aria-pressed', mine ? 'true' : 'false');
        button.title = mine ? 'Click to remove your vote' : 'Vote for this answer';
        var bar = el('span', 'poll-bar');
        bar.style.width = percent + '%';
        button.appendChild(bar);
        var row = el('span', 'poll-option-row');
        row.appendChild(el('span', 'poll-option-text', String(option && option.text != null ? option.text : '')));
        row.appendChild(
          el('span', 'poll-option-count', votes + ' vote' + (votes === 1 ? '' : 's') + ' · ' + percent + '%'),
        );
        button.appendChild(row);
        card.appendChild(button);
      });
      var foot = el('div', 'poll-foot');
      foot.appendChild(el('span', '', total + ' vote' + (total === 1 ? '' : 's')));
      foot.appendChild(el('span', '', pollEndsLabel(poll)));
      card.appendChild(foot);
      return card;
    }

    function messageNode(message, readOnly) {
      var author = authorFor(message);
      var dmContext = state.view === 'dms';
      var classes = 'message';
      if (message.pending) classes += ' pending';
      if (message.pinned) classes += ' pinned';
      if (message.system) classes += ' system';
      var article = el('article', classes);
      article.setAttribute('data-message-id', message.id || '');
      article.appendChild(avatarNode(author, 'large'));

      var content = el('div', 'message-content');
      if (message.forwardedFrom && typeof message.forwardedFrom === 'object') {
        var forwarded = el('div', 'forwarded-ref');
        var forwardedText =
          'Forwarded from #' + (message.forwardedFrom.channelName || 'channel');
        if (message.forwardedFrom.guildName) {
          forwardedText += ' in ' + message.forwardedFrom.guildName;
        }
        forwarded.appendChild(el('span', 'forwarded-text', forwardedText));
        content.appendChild(forwarded);
      }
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
      if (state.savedIds[message.id]) {
        var savedMark = el('span', 'saved-mark', '🔖');
        savedMark.title = 'Saved message';
        head.appendChild(savedMark);
      }
      content.appendChild(head);
      var editing = state.editingMessage && state.editingMessage.id === message.id;
      if (editing) {
        var editForm = el('form', 'message-edit');
        editForm.setAttribute('data-message-edit-form', '');
        var editArea = el('textarea');
        editArea.value = state.editingMessage.content || '';
        editArea.maxLength = 4000;
        editArea.setAttribute('aria-label', 'Edit message');
        editArea.setAttribute('data-message-edit-input', '');
        editForm.appendChild(editArea);
        var editActions = el('div', 'message-edit-actions');
        var saveEdit = el('button', 'button small', 'Save');
        saveEdit.type = 'submit';
        saveEdit.setAttribute('data-edit-save', message.id);
        var cancelEdit = el('button', 'button ghost small', 'Cancel');
        cancelEdit.type = 'button';
        cancelEdit.setAttribute('data-edit-cancel', message.id);
        editActions.appendChild(saveEdit);
        editActions.appendChild(cancelEdit);
        editForm.appendChild(editActions);
        content.appendChild(editForm);
      } else if (!(message.poll && typeof message.poll === 'object')) {
        content.appendChild(el('div', 'message-body', message.content || ''));
      }

      if (Array.isArray(message.attachments) && message.attachments.length) {
        var attachments = el('div', 'attachments');
        message.attachments.forEach(function (attachment) {
          attachments.appendChild(attachmentNode(attachment));
        });
        content.appendChild(attachments);
      }

      appendLinkPreview(content, message);

      var canReact = !readOnly && !dmContext && message.id && !message.pending && !message.system;
      if (message.reactions && typeof message.reactions === 'object') {
        var reactions = el('div', 'reactions');
        Object.keys(message.reactions).forEach(function (emoji) {
          var users = message.reactions[emoji];
          if (!Array.isArray(users) || !users.length) return;
          var mine = state.user && users.indexOf(state.user.id) !== -1;
          var chip = canReact ? el('button', mine ? 'reaction mine' : 'reaction') : el('span', mine ? 'reaction mine' : 'reaction');
          chip.type = 'button';
          chip.title = users.length + ' reaction' + (users.length === 1 ? '' : 's');
          if (canReact) {
            chip.setAttribute('data-toggle-reaction', message.id);
            chip.setAttribute('data-reaction-emoji', emoji);
            chip.setAttribute('aria-label', (mine ? 'Remove ' : 'Add ') + emoji + ' reaction');
          }
          chip.appendChild(el('span', 'emoji', emoji));
          chip.appendChild(el('span', 'count', users.length));
          reactions.appendChild(chip);
        });
        if (reactions.childNodes.length) content.appendChild(reactions);
      }

      if (message.poll && typeof message.poll === 'object') {
        content.appendChild(pollNode(message.poll, message.id, readOnly || dmContext || message.pending));
      }

      if (message.replyCount > 0 && !dmContext && !readOnly && message.id) {
        var replyCount = el(
          'button',
          'reply-count',
          '💬 ' + message.replyCount + ' repl' + (message.replyCount === 1 ? 'y' : 'ies'),
        );
        replyCount.type = 'button';
        replyCount.setAttribute('data-open-thread', message.id);
        replyCount.setAttribute('aria-label', 'Open thread with ' + message.replyCount + ' replies');
        content.appendChild(replyCount);
      }

      if (!readOnly && !editing && state.user && message.id && !message.system && !message.pending) {
        var own = author && author.id === state.user.id;
        var canDelete = own || (!dmContext && state.flags.canManageMessages === true);
        var messageActions = el('div', 'message-actions');
        if (!dmContext) {
          var reactButton = el('button', 'message-action', 'React');
          reactButton.type = 'button';
          reactButton.setAttribute('data-reaction-picker', message.id);
          reactButton.setAttribute('aria-label', 'Add a reaction');
          reactButton.setAttribute('aria-expanded', state.reactionPickerFor === message.id ? 'true' : 'false');
          messageActions.appendChild(reactButton);
        }
        var saveButton = el('button', 'message-action' + (state.savedIds[message.id] ? ' saved' : ''), state.savedIds[message.id] ? 'Saved' : 'Save');
        saveButton.type = 'button';
        saveButton.setAttribute('data-toggle-save', message.id);
        saveButton.setAttribute('aria-label', state.savedIds[message.id] ? 'Remove from saved' : 'Save message');
        messageActions.appendChild(saveButton);
        if (!own) {
          var reportButton = el('button', 'message-action', 'Report');
          reportButton.type = 'button';
          reportButton.setAttribute('data-report-message', message.id);
          reportButton.setAttribute('aria-label', 'Report message');
          messageActions.appendChild(reportButton);
        }
        if (!dmContext) {
          var replyButton = el('button', 'message-action', 'Reply');
          replyButton.type = 'button';
          replyButton.setAttribute('data-reply-message', message.id);
          replyButton.setAttribute('aria-label', 'Reply to message');
          messageActions.appendChild(replyButton);
          var forwardButton = el('button', 'message-action', 'Forward');
          forwardButton.type = 'button';
          forwardButton.setAttribute('data-forward-message', message.id);
          forwardButton.setAttribute('aria-label', 'Forward message');
          messageActions.appendChild(forwardButton);
          if (state.flags.canPin === true) {
            var pinButton = el('button', 'message-action', message.pinned ? 'Unpin' : 'Pin');
            pinButton.type = 'button';
            pinButton.setAttribute('data-toggle-pin', message.id);
            pinButton.setAttribute('aria-label', message.pinned ? 'Unpin message' : 'Pin message');
            messageActions.appendChild(pinButton);
          }
        }
        if (own) {
          var editButton = el('button', 'message-action', 'Edit');
          editButton.type = 'button';
          editButton.setAttribute('data-edit-message', message.id);
          editButton.setAttribute('aria-label', 'Edit message');
          messageActions.appendChild(editButton);
        }
        if (canDelete) {
          var deleteButton = el('button', 'message-action danger', 'Delete');
          deleteButton.type = 'button';
          deleteButton.setAttribute('data-delete-message', message.id);
          deleteButton.setAttribute('aria-label', 'Delete message');
          messageActions.appendChild(deleteButton);
        }
        if (messageActions.childNodes.length) content.appendChild(messageActions);
        if (!dmContext && state.reactionPickerFor === message.id) {
          var picker = el('div', 'reaction-picker');
          QUICK_REACTIONS.forEach(function (emoji) {
            var pick = el('button', 'reaction-pick', emoji);
            pick.type = 'button';
            pick.setAttribute('data-toggle-reaction', message.id);
            pick.setAttribute('data-reaction-emoji', emoji);
            pick.setAttribute('aria-label', 'React with ' + emoji);
            picker.appendChild(pick);
          });
          content.appendChild(picker);
        }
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
      if (state.view === 'hangouts') {
        var hangout = activeHangout();
        if (!hangout) {
          messageScroll.appendChild(
            emptyState(
              'Hangouts',
              'Start a small hangout with friends, then chat or jump into a call together.',
            ),
          );
          return;
        }
        if (!state.hangoutLoaded[hangout.id]) {
          messageScroll.appendChild(emptyState(hangout.name || 'Hangout', 'Loading messages…'));
          return;
        }
        if (!state.hangoutMessages.length) {
          messageScroll.appendChild(
            emptyState(hangout.name || 'Hangout', 'No messages here yet. Say hello.'),
          );
          return;
        }
        var hangoutList = el('div', 'message-list');
        state.hangoutMessages.forEach(function (message) {
          hangoutList.appendChild(messageNode(message, true));
        });
        messageScroll.appendChild(hangoutList);
        if (wasNearBottom) messageScroll.scrollTop = messageScroll.scrollHeight;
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
        var dmMissed = state.missedCalls[dm.id] || [];
        if (dmMissed.length) {
          var missedBox = el('div', 'dm-missed-list');
          dmMissed.forEach(function (item) {
            var itemRow = el('div', 'dm-missed-row');
            var callerName = item.caller && (item.caller.displayName || item.caller.username);
            itemRow.appendChild(
              el(
                'span',
                'dm-missed-text',
                (dm.isGroup ? 'Missed group call' : 'Missed call') +
                  ' from ' +
                  (callerName || 'Someone') +
                  ' · ' +
                  formatTime(item.createdAt),
              ),
            );
            var callBack = el('button', 'button small', 'Call back');
            callBack.type = 'button';
            callBack.setAttribute('data-missed-call', dm.id);
            itemRow.appendChild(callBack);
            var dismissMissed = el('button', 'button ghost small', 'Dismiss');
            dismissMissed.type = 'button';
            dismissMissed.setAttribute('data-missed-dismiss', dm.id);
            dismissMissed.setAttribute('data-missed-id', item.id);
            itemRow.appendChild(dismissMissed);
            missedBox.appendChild(itemRow);
          });
          messageScroll.appendChild(missedBox);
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
          if (!state.dmLoaded[dm.id] && state.dmErrors[dm.id]) {
            var errorBox = emptyState(dmTitle(dm), state.dmErrors[dm.id]);
            var retryBtn = el('button', 'button small', 'Try again');
            retryBtn.type = 'button';
            retryBtn.setAttribute('data-dm-retry', dm.id);
            errorBox.appendChild(retryBtn);
            messageScroll.appendChild(errorBox);
            return;
          }
          messageScroll.appendChild(
            emptyState(
              dmTitle(dm),
              state.dmLoaded[dm.id] ? 'No messages here yet. Say hello.' : 'Loading messages…',
            ),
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
              ? 'Use the voice panel above to join, mute, share video or screen, and manage stage speakers.'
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
      if (state.view === 'hangouts') {
        var hangout = activeHangout();
        if (!hangout) {
          sidebar.appendChild(el('div', 'member-group-title', 'Hangouts'));
          sidebar.appendChild(el('div', 'channel-empty', 'Pick a hangout to see its members.'));
          return;
        }
        var people = hangout.members || [];
        sidebar.appendChild(
          el(
            'div',
            'member-group-title',
            'Members — ' + people.length,
          ),
        );
        people.forEach(function (member) {
          if (!member || !member.id) return;
          rememberUser(member);
          var row = el('div', 'member-row');
          row.setAttribute('data-member-id', member.id);
          row.appendChild(avatarNode(member, 'small'));
          var meta = el('div', 'member-meta');
          var name = el('div', 'member-name', memberLabel(member));
          if (member.id === hangout.ownerId) name.appendChild(el('span', 'bot-tag', 'OWNER'));
          meta.appendChild(name);
          meta.appendChild(
            el('div', 'member-role', state.user && member.id === state.user.id ? 'You' : 'Member'),
          );
          row.appendChild(meta);
          sidebar.appendChild(row);
        });
        return;
      }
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
      } else if (state.view === 'hangouts') {
        var hangout = activeHangout();
        usable = !!hangout;
        placeholder = hangout
          ? 'Message ' + (hangout.name || 'Hangout')
          : 'Pick or start a hangout to type';
      } else {
        var channel = activeChannel();
        usable = !!(channel && (channel.type === 'text' || channel.type === 'forum'));
        if (channel && (channel.type === 'voice' || channel.type === 'stage')) {
          usable = false;
          var inVoice = state.voice && state.voice.roomId === channel.id;
          placeholder = inVoice
            ? 'You are in this ' + (channel.type === 'stage' ? 'stage' : 'voice room') + '. Use the voice panel above.'
            : 'Join ' + (channel.type === 'stage' ? 'the stage' : 'voice') + ' to use the call controls';
        } else if (usable) {
          placeholder = 'Message #' + (channel.name || 'channel');
        }
        disabledByFlags = state.flags.canSend === false || guildPostingLocked(activeGuild());
      }
      var composerDisabled = !usable || disabledByFlags;
      input.disabled = composerDisabled;
      input.placeholder = placeholder;
      input.setAttribute('aria-label', placeholder);
      var composerButtons = panel.querySelectorAll('button');
      for (var buttonIndex = 0; buttonIndex < composerButtons.length; buttonIndex += 1) {
        composerButtons[buttonIndex].disabled = composerDisabled;
      }
      if (composerDisabled) {
        panel.classList.add('disabled');
      } else {
        panel.classList.remove('disabled');
      }
      var replyPreview = $('[data-reply-preview]');
      if (replyPreview) {
        replyPreview.textContent = '';
        if (state.replyTarget && state.view === 'guild' && usable) {
          replyPreview.hidden = false;
          replyPreview.appendChild(
            el(
              'span',
              'reply-preview-text',
              'Replying to ' +
                (state.replyTarget.authorName || 'Someone') +
                (state.replyTarget.content ? ': ' + state.replyTarget.content : ''),
            ),
          );
          var cancelReplyButton = el('button', 'button ghost small', 'Cancel');
          cancelReplyButton.type = 'button';
          cancelReplyButton.setAttribute('data-cancel-reply', '');
          replyPreview.appendChild(cancelReplyButton);
        } else {
          replyPreview.hidden = true;
        }
      }
      var pollAllowed =
        state.view === 'guild' &&
        usable &&
        !disabledByFlags &&
        state.flags.canCreatePolls === true &&
        !!(state.activeChannelId && activeChannel());
      var pollToggle = $('[data-poll-toggle]');
      if (pollToggle) pollToggle.hidden = !pollAllowed;
      if (!pollAllowed && state.pollBuilderOpen) state.pollBuilderOpen = false;
      renderPollBuilder();
    }

    function resetPollDraft() {
      state.pollQuestion = '';
      state.pollOptions = ['', ''];
      state.pollDuration = '24';
      state.pollError = '';
    }

    function renderPollBuilder() {
      var box = $('[data-poll-builder]');
      if (!box) return;
      box.textContent = '';
      if (!state.pollBuilderOpen) {
        box.hidden = true;
        return;
      }
      if (state.view !== 'guild' || !state.activeChannelId) {
        state.pollBuilderOpen = false;
        box.hidden = true;
        return;
      }
      box.hidden = false;
      var form = el('form', 'poll-form');
      form.setAttribute('data-poll-form', '');
      form.appendChild(el('div', 'poll-form-title', 'Create a poll'));
      var question = el('input', 'poll-field');
      question.type = 'text';
      question.maxLength = 300;
      question.placeholder = 'Poll question';
      question.value = state.pollQuestion;
      question.setAttribute('aria-label', 'Poll question');
      question.setAttribute('data-poll-question', '');
      form.appendChild(question);
      var optionList = el('div', 'poll-option-inputs');
      state.pollOptions.forEach(function (value, index) {
        var row = el('div', 'poll-option-edit');
        var input = el('input', 'poll-field');
        input.type = 'text';
        input.maxLength = 55;
        input.placeholder = 'Answer ' + (index + 1);
        input.value = value;
        input.setAttribute('aria-label', 'Answer ' + (index + 1));
        input.setAttribute('data-poll-option', String(index));
        row.appendChild(input);
        if (state.pollOptions.length > 2) {
          var remove = el('button', 'button ghost small', '✕');
          remove.type = 'button';
          remove.title = 'Remove answer';
          remove.setAttribute('aria-label', 'Remove answer ' + (index + 1));
          remove.setAttribute('data-poll-remove-option', String(index));
          row.appendChild(remove);
        }
        optionList.appendChild(row);
      });
      form.appendChild(optionList);
      var controls = el('div', 'poll-form-controls');
      if (state.pollOptions.length < 10) {
        var addOption = el('button', 'button ghost small', 'Add answer');
        addOption.type = 'button';
        addOption.setAttribute('data-poll-add-option', '');
        controls.appendChild(addOption);
      }
      var duration = el('select', 'poll-duration');
      duration.setAttribute('aria-label', 'Poll length');
      duration.setAttribute('data-poll-duration', '');
      [
        ['1', '1 hour'],
        ['24', '1 day'],
        ['72', '3 days'],
        ['168', '1 week'],
        ['0', 'No end time'],
      ].forEach(function (choice) {
        var option = el('option', '', choice[1]);
        option.value = choice[0];
        if (String(state.pollDuration) === choice[0]) option.selected = true;
        duration.appendChild(option);
      });
      controls.appendChild(duration);
      var post = el('button', 'button small', state.pollBusy ? 'Posting…' : 'Post poll');
      post.type = 'submit';
      post.disabled = !!state.pollBusy;
      controls.appendChild(post);
      var cancel = el('button', 'button ghost small', 'Cancel');
      cancel.type = 'button';
      cancel.disabled = !!state.pollBusy;
      cancel.setAttribute('data-poll-cancel', '');
      controls.appendChild(cancel);
      form.appendChild(controls);
      if (state.pollError) form.appendChild(el('div', 'poll-form-error', state.pollError));
      box.appendChild(form);
    }

    async function submitPoll(form) {
      if (!form || state.pollBusy) return;
      var questionInput = form.querySelector('[data-poll-question]');
      if (questionInput) state.pollQuestion = questionInput.value;
      form.querySelectorAll('[data-poll-option]').forEach(function (input) {
        var index = Number(input.getAttribute('data-poll-option'));
        if (isFinite(index) && index >= 0 && index < state.pollOptions.length) {
          state.pollOptions[index] = input.value;
        }
      });
      var question = String(state.pollQuestion || '').trim();
      var options = state.pollOptions.map(function (value) {
        return String(value || '').trim();
      });
      if (!question) {
        state.pollError = 'Write a poll question.';
        renderPollBuilder();
        return;
      }
      if (options.some(function (value) { return !value; })) {
        state.pollError = 'Fill in every answer.';
        renderPollBuilder();
        return;
      }
      if (!state.activeChannelId || state.view !== 'guild') return;
      state.pollBusy = true;
      state.pollError = '';
      renderPollBuilder();
      try {
        var result = await api('/api/channels/' + encodeURIComponent(state.activeChannelId) + '/polls', {
          method: 'POST',
          body: { question: question, options: options, durationHours: Number(state.pollDuration) },
        });
        state.pollBusy = false;
        if (result && result.message) {
          resetPollDraft();
          state.pollBuilderOpen = false;
          renderPollBuilder();
          upsertMessage(result.message, true);
        } else {
          state.pollError = 'Could not create the poll.';
          renderPollBuilder();
        }
      } catch (error) {
        state.pollBusy = false;
        if (error && error.status === 401) {
          window.location.href = '/login';
          return;
        }
        state.pollError = (error && error.message) || 'Could not create the poll.';
        renderPollBuilder();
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

    function safeBackgroundUrl(value) {
      var text = typeof value === 'string' ? value.trim() : '';
      if (!text) return '';
      if (/^\/api\/media\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(text)) {
        return text;
      }
      if (/["'()\\\s]/.test(text)) return '';
      try {
        var url = new URL(text);
        if (url.protocol === 'https:') return url.href;
      } catch (error) {
        return '';
      }
      return '';
    }

    function applyAppearance(appearance) {
      var choice = appearance && typeof appearance === 'object' ? appearance : {};
      applyTheme(choice.theme || document.body.getAttribute('data-theme') || 'midnight');
      var url = safeBackgroundUrl(choice.customUrl || (state.user && state.user.backgroundUrl) || '');
      if (url) {
        document.body.classList.add('cove-has-background');
        document.body.style.setProperty('--cove-bg-image', 'url("' + url + '")');
        var dim = Number(choice.dim);
        if (!isFinite(dim)) dim = 38;
        dim = Math.max(0, Math.min(80, dim));
        document.body.style.setProperty('--cove-bg-dim', String(dim / 100));
      } else {
        document.body.classList.remove('cove-has-background');
        document.body.style.removeProperty('--cove-bg-image');
        document.body.style.removeProperty('--cove-bg-dim');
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
        loadDmInvites();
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

    async function loadDmMissed(dmId) {
      if (!dmId) return;
      try {
        var data = await api('/api/dms/' + encodeURIComponent(dmId) + '/missed');
        if (state.activeDmId !== dmId) return;
        state.missedCalls[dmId] = Array.isArray(data && data.missed) ? data.missed : [];
        if (state.view === 'dms' && state.activeDmId === dmId) renderMessages();
      } catch (error) {
        /* missed calls are supplementary */
      }
    }

    async function dismissMissedCall(dmId, missedId) {
      if (!dmId || !missedId) return;
      state.missedCalls[dmId] = (state.missedCalls[dmId] || []).filter(function (item) {
        return item.id !== missedId;
      });
      if (state.view === 'dms' && state.activeDmId === dmId) renderMessages();
      try {
        await api(
          '/api/dms/' + encodeURIComponent(dmId) + '/missed/' + encodeURIComponent(missedId),
          { method: 'DELETE' },
        );
      } catch (error) {
        showNotice(error.message || 'Could not dismiss the missed call.');
      }
    }

    async function loadDmMessages(dmId, background) {
      if (!dmId || state.dmLoading[dmId]) return;
      state.dmLoading[dmId] = true;
      delete state.dmErrors[dmId];
      try {
        var data = await api('/api/dms/' + encodeURIComponent(dmId) + '/messages?limit=50');
        var messages = Array.isArray(data.messages) ? data.messages : [];
        messages.forEach(function (message) {
          if (message && message.author) rememberAuthor(message.author);
        });
        state.dmCache[dmId] = messages;
        state.dmLoaded[dmId] = true;
        if (state.activeDmId !== dmId || background) return;
        state.dmMessages = messages.slice();
        renderChatHeader();
        renderMessages();
        renderComposer();
        markDmRead(dmId);
        if (state.pendingJumpId && state.pendingJumpDm === dmId) {
          var pendingDmJump = state.pendingJumpId;
          state.pendingJumpId = null;
          state.pendingJumpChannel = null;
          state.pendingJumpDm = null;
          if (!scrollToMessage(pendingDmJump)) {
            if (data.hasMore) {
              loadOlderUntil(pendingDmJump, 'dm', dmId).then(function (found) {
                if (!found) {
                  pushToast('That message is older than the loaded history.', 'error');
                  scrollToBottom();
                }
              });
            } else {
              pushToast('That message is not in the loaded history.', 'error');
              scrollToBottom();
            }
          }
        } else {
          scrollToBottom();
        }
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        state.dmErrors[dmId] = error.message || 'Could not load messages.';
        if (!background) {
          showNotice(state.dmErrors[dmId]);
          renderMessages();
        }
      } finally {
        delete state.dmLoading[dmId];
      }
    }

    function mergeDmMessage(list, message) {
      var index = -1;
      for (var i = 0; i < list.length; i += 1) {
        if (list[i].id === message.id) {
          index = i;
          break;
        }
      }
      if (index >= 0) {
        var merged = {};
        Object.keys(list[index]).forEach(function (key) {
          merged[key] = list[index][key];
        });
        Object.keys(message).forEach(function (key) {
          merged[key] = message[key];
        });
        list[index] = merged;
      } else {
        list.push(message);
      }
      return list;
    }

    function cacheActiveDm() {
      if (state.activeDmId && state.dmLoaded[state.activeDmId]) {
        state.dmCache[state.activeDmId] = state.dmMessages.slice();
      }
    }

    function warmDmMessages(exceptId) {
      if (state.dmWarmTimer) {
        clearTimeout(state.dmWarmTimer);
        state.dmWarmTimer = null;
      }
      var ids = state.dms
        .filter(function (entry) {
          return entry.dm && entry.dm.requestState !== 'pending' && entry.dm.id !== exceptId;
        })
        .map(function (entry) {
          return entry.dm.id;
        });
      var index = 0;
      function next() {
        if (state.view !== 'dms' || index >= ids.length) return;
        var dmId = ids[index++];
        var finish = function () {
          state.dmWarmTimer = setTimeout(next, 80);
        };
        if (state.dmCache[dmId] || state.dmLoading[dmId]) {
          finish();
          return;
        }
        Promise.resolve(loadDmMessages(dmId, true)).then(finish, finish);
      }
      state.dmWarmTimer = setTimeout(next, 250);
    }

    function upsertDmMessage(message, scroll) {
      if (!message || !message.id) return;
      if (message.author) rememberAuthor(message.author);
      if (message.dmId && message.dmId !== state.activeDmId) {
        if (state.dmCache[message.dmId] || state.dmLoaded[message.dmId]) {
          state.dmCache[message.dmId] = mergeDmMessage(state.dmCache[message.dmId] || [], message);
        }
        var otherEntry = findDmEntry(message.dmId);
        if (otherEntry) otherEntry.dm.lastMessage = message;
        return;
      }
      state.dmMessages = mergeDmMessage(state.dmMessages, message);
      if (message.dmId) {
        var entry = findDmEntry(message.dmId);
        if (entry) entry.dm.lastMessage = message;
        cacheActiveDm();
      }
      renderMessages();
      if (scroll) scrollToBottom();
    }

    function showGuildView() {
      state.view = 'guild';
      if (state.sidePanel === 'thread') state.sidePanel = null;
      state.replyTarget = null;
      if (state.activeChannelId) history.replaceState(null, '', '/app?channel=' + encodeURIComponent(state.activeChannelId));
      else history.replaceState(null, '', '/app');
      renderAll();
      var channel = activeChannel();
      if (channel && (channel.type === 'text' || channel.type === 'forum')) loadMessages(channel.id);
    }

    function showFriendsView() {
      state.view = 'friends';
      state.sidePanel = null;
      state.replyTarget = null;
      history.replaceState(null, '', '/app?view=friends');
      renderAll();
      if (!state.friendsLoaded) loadFriends();
    }

    async function showDmsView() {
      state.view = 'dms';
      state.replyTarget = null;
      if (state.sidePanel === 'pins' || state.sidePanel === 'thread') state.sidePanel = null;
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
      if (state.pendingJumpDm && state.pendingJumpDm !== dmId) {
        state.pendingJumpId = null;
        state.pendingJumpChannel = null;
        state.pendingJumpDm = null;
      }
      var previousDmId = state.activeDmId;
      if (previousDmId && previousDmId !== dmId) {
        cacheActiveDm();
      }
      state.view = 'dms';
      state.activeDmId = dmId;
      state.replyTarget = null;
      state.reactionPickerFor = null;
      if (state.sidePanel === 'pins' || state.sidePanel === 'thread') state.sidePanel = null;
      if (previousDmId !== dmId) {
        var cachedDm = state.dmCache[dmId];
        state.dmMessages = cachedDm ? cachedDm.slice() : [];
        state.dmLoaded[dmId] = Boolean(cachedDm);
      }
      if (updateHistory !== false) history.replaceState(null, '', '/app?dm=' + encodeURIComponent(dmId));
      setComposerHint('', false);
      renderAll();
      loadDmMessages(dmId);
      loadDmMissed(dmId);
      warmDmMessages(dmId);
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

    function sixDigitHex(value) {
      var text = typeof value === 'string' ? value.trim() : '';
      if (/^#[0-9a-fA-F]{6}$/.test(text)) return text.toLowerCase();
      if (/^#[0-9a-fA-F]{3}$/.test(text)) {
        return ('#' + text.charAt(1) + text.charAt(1) + text.charAt(2) + text.charAt(2) + text.charAt(3) + text.charAt(3)).toLowerCase();
      }
      return '#8b7cf6';
    }

    function settingsAppearance() {
      var current = state.appearance && typeof state.appearance === 'object' ? state.appearance : {};
      var user = state.user || {};
      var dim = Number(current.dim);
      if (!isFinite(dim)) dim = 38;
      return {
        theme: current.theme || document.body.getAttribute('data-theme') || 'midnight',
        customUrl: safeBackgroundUrl(current.customUrl) || safeBackgroundUrl(user.backgroundUrl) || '',
        dim: Math.max(0, Math.min(80, Math.round(dim))),
      };
    }

    function mergeAccountUser(updated) {
      if (!updated || typeof updated !== 'object' || !state.user) return;
      Object.keys(updated).forEach(function (key) {
        state.user[key] = updated[key];
      });
      rememberUser(state.user);
      state.guilds.forEach(function (guild) {
        (guild.members || []).forEach(function (member) {
          if (member && member.id === state.user.id) {
            Object.keys(updated).forEach(function (key) {
              member[key] = updated[key];
            });
          }
        });
      });
      if (state.usersById[state.user.id]) {
        Object.keys(updated).forEach(function (key) {
          state.usersById[state.user.id][key] = updated[key];
        });
      }
      renderUser();
    }

    var SETTINGS_SOUNDS = [
      { id: 'message', label: 'Channel message', freq: 660 },
      { id: 'dm', label: 'Direct message', freq: 720 },
      { id: 'mention', label: 'Mention', freq: 880 },
      { id: 'friend', label: 'Friend request', freq: 780 },
      { id: 'join', label: 'Someone joins voice', freq: 560 },
      { id: 'leave', label: 'Someone leaves voice', freq: 480 },
      { id: 'mute', label: 'Mute', freq: 360 },
      { id: 'unmute', label: 'Unmute', freq: 520 },
      { id: 'deafen', label: 'Deafen', freq: 320 },
      { id: 'undeafen', label: 'Undeafen', freq: 500 },
      { id: 'error', label: 'Error', freq: 280 },
    ];

    function settingsSoundOn() {
      try {
        return localStorage.getItem('cove:sounds') !== 'off';
      } catch (error) {
        return true;
      }
    }

    function settingsSoundPrefs() {
      try {
        var parsed = JSON.parse(localStorage.getItem('cove:sound.preferences') || '{}');
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch (error) {
        return {};
      }
    }

    function settingsSoundChoice(name) {
      return settingsSoundPrefs()[name] !== false;
    }

    function playSettingsTone(name) {
      var entry = null;
      SETTINGS_SOUNDS.forEach(function (item) {
        if (item.id === name) entry = item;
      });
      if (!entry || !settingsSoundOn() || !settingsSoundChoice(name)) return;
      try {
        var Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return;
        var ctx = new Ctor();
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = entry.freq;
        gain.gain.setValueAtTime(0.0001, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.08, ctx.currentTime + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.24);
        window.setTimeout(function () {
          try {
            ctx.close();
          } catch (error) {
            /* already closed */
          }
        }, 400);
      } catch (error) {
        /* sound is a bonus */
      }
    }

    function renderSettingsBilling() {
      var status = $('[data-settings-billing-status]');
      var box = $('[data-settings-billing-plans]');
      var notice = $('[data-settings-billing-notice]');
      var portal = $('[data-settings-billing-portal]');
      var terms = $('[data-settings-billing-terms]');
      if (!status || !box) return;
      box.textContent = '';
      if (notice) {
        notice.hidden = !state.settingsBillingNotice;
        notice.textContent = state.settingsBillingNotice || '';
      }
      if (state.settingsBillingError) {
        status.textContent = state.settingsBillingError;
        if (portal) portal.hidden = true;
        return;
      }
      var billing = state.settingsBilling;
      if (!billing) {
        status.textContent = 'Loading your plan…';
        if (portal) portal.hidden = true;
        if (terms) terms.disabled = true;
        return;
      }
      if (terms) {
        terms.disabled = false;
        if (billing.termsAccepted) terms.checked = true;
      }
      var current = billing.plan || (state.user && state.user.plan) || 'free';
      var renews = billing.renewsAt ? ' · renews ' + formatTime(billing.renewsAt) : '';
      status.textContent =
        'Current plan: ' + (billing.planName || current) + renews +
        (billing.configured === false ? ' · Payments are not switched on for this instance yet.' : '');
      var plans = Array.isArray(billing.plans) ? billing.plans.slice() : [];
      plans.sort(function (left, right) {
        return Number((left && left.priceCents) || 0) - Number((right && right.priceCents) || 0);
      });
      plans.forEach(function (plan) {
        if (!plan || !plan.id) return;
        var card = el('div', 'settings-plan-card');
        card.setAttribute('data-plan', plan.id);
        if (plan.id === current) card.classList.add('active');
        card.appendChild(el('div', 'settings-plan-name', plan.name || plan.id));
        var cents = Number(plan.priceCents || 0);
        var price = cents === 0 ? 'Free forever' : '$' + (cents % 100 === 0 ? cents / 100 : (cents / 100).toFixed(2)) + ' / month';
        card.appendChild(el('div', 'settings-plan-price', price + (plan.servers ? ' · ' + plan.servers + ' servers' : '')));
        var button = el('button', 'button ' + (plan.id === current ? 'ghost' : 'secondary') + ' small');
        button.type = 'button';
        button.setAttribute('data-settings-billing-choose', plan.id);
        button.disabled = state.settingsBillingBusy !== '' || plan.id === current;
        button.textContent =
          plan.id === current
            ? 'Current plan'
            : state.settingsBillingBusy === plan.id
              ? 'Updating…'
              : plan.id === 'free'
                ? 'Go to billing'
                : 'Choose ' + (plan.name || plan.id);
        card.appendChild(button);
        box.appendChild(card);
      });
      if (portal) portal.hidden = !billing.canManage;
    }

    async function loadSettingsBilling() {
      state.settingsBillingError = '';
      try {
        var query = new URLSearchParams(window.location.search);
        var sessionId = query.get('session_id');
        if (query.get('billing') === 'success' && sessionId) {
          try {
            await api('/api/billing/confirm', { method: 'POST', body: { sessionId: sessionId } });
            state.settingsBillingNotice = 'Your plan is active. Thank you.';
          } catch (confirmError) {
            state.settingsBillingError = confirmError.message || 'Could not confirm the payment.';
          }
        }
        var billing = await api('/api/billing');
        state.settingsBilling = billing && typeof billing === 'object' ? billing : {};
        if (state.user && state.settingsBilling.plan) {
          state.user.plan = state.settingsBilling.plan;
        }
        if (query.get('billing') || query.get('session_id')) {
          query.delete('billing');
          query.delete('session_id');
          var cleaned = window.location.pathname + (query.toString() ? '?' + query.toString() : '');
          try {
            window.history.replaceState(null, '', cleaned);
          } catch (historyError) {
            /* optional */
          }
        }
      } catch (error) {
        if (error.status === 401) return;
        state.settingsBillingError = error.message || 'Could not read your plan.';
      }
      renderSettingsBilling();
    }

    function renderSettingsBlocked() {
      var box = $('[data-settings-blocked]');
      if (!box) return;
      box.textContent = '';
      if (state.settingsBlockedError) {
        box.appendChild(el('p', 'settings-help', state.settingsBlockedError));
        return;
      }
      if (!state.settingsBlocked) {
        box.appendChild(el('p', 'settings-help', 'Loading blocked people…'));
        return;
      }
      var blocked = Array.isArray(state.settingsBlocked.blocked) ? state.settingsBlocked.blocked : [];
      if (!blocked.length) {
        box.appendChild(el('p', 'settings-help', 'Nobody is blocked.'));
        return;
      }
      blocked.forEach(function (entry) {
        var person = (entry && entry.user) || {};
        var row = el('div', 'settings-blocked-row');
        var info = el('div', 'settings-blocked-info');
        info.appendChild(el('div', 'settings-device-name', person.displayName || person.username || 'Unknown user'));
        if (person.username) info.appendChild(el('div', 'settings-device-meta', '@' + person.username));
        row.appendChild(info);
        var button = el('button', 'button ghost small', state.settingsBlockedBusy === person.id ? '…' : 'Unblock');
        button.type = 'button';
        button.disabled = Boolean(state.settingsBlockedBusy);
        button.setAttribute('data-settings-unblock', person.id || '');
        row.appendChild(button);
        box.appendChild(row);
      });
    }

    async function loadSettingsBlocked() {
      state.settingsBlockedError = '';
      renderSettingsBlocked();
      try {
        var data = await api('/api/blocks');
        state.settingsBlocked = data && typeof data === 'object' ? data : { blocked: [] };
      } catch (error) {
        if (error.status === 401) return;
        state.settingsBlockedError = error.message || 'Could not load the blocked list.';
      }
      renderSettingsBlocked();
    }

    function settingsPushSupported() {
      return (
        'serviceWorker' in navigator &&
        'PushManager' in window &&
        typeof Notification !== 'undefined'
      );
    }

    function settingsPushRegistration() {
      if (!('serviceWorker' in navigator)) return Promise.resolve(null);
      return Promise.race([
        navigator.serviceWorker.ready.catch(function () {
          return null;
        }),
        new Promise(function (resolve) {
          window.setTimeout(function () {
            resolve(null);
          }, 1800);
        }),
      ]);
    }

    function settingsPushKeyBytes(base64) {
      var padded = String(base64 || '').replace(/-/g, '+').replace(/_/g, '/');
      var raw = window.atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, '='));
      var bytes = new Uint8Array(raw.length);
      for (var i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
      return bytes;
    }

    async function settingsPushState() {
      if (!settingsPushSupported()) return 'unsupported';
      var registration = await settingsPushRegistration();
      if (!registration) return 'off';
      try {
        var subscription = await registration.pushManager.getSubscription();
        if (!subscription) return 'off';
        return Notification.permission === 'granted' ? 'on' : 'off';
      } catch (error) {
        return 'off';
      }
    }

    function renderSettingsPushButton() {
      var button = $('[data-settings-push-toggle]');
      var status = $('[data-settings-push-status]');
      if (!button) return;
      if (!settingsPushSupported()) {
        button.disabled = true;
        button.setAttribute('aria-pressed', 'false');
        button.textContent = 'Not supported in this browser';
        if (status) status.textContent = 'This browser cannot show notices. On an iPhone, add Cove to the Home Screen first.';
        return;
      }
      button.disabled = false;
      button.textContent = 'Checking…';
      settingsPushState().then(function (pushState) {
        button.setAttribute('aria-pressed', pushState === 'on' ? 'true' : 'false');
        button.textContent = pushState === 'on' ? 'Notices on for this device' : 'Turn on notices';
        if (status) {
          status.textContent =
            pushState === 'on'
              ? 'Notices are on for this device.'
              : 'A call, a mention or a direct message arrives as a system notice while Cove is closed.';
        }
      });
    }

    async function toggleSettingsPush() {
      var button = $('[data-settings-push-toggle]');
      if (!button || button.disabled || !settingsPushSupported()) return;
      button.disabled = true;
      var turningOn = button.getAttribute('aria-pressed') !== 'true';
      try {
        if (turningOn) {
          if (typeof Notification.requestPermission === 'function') {
            var permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
            if (permission !== 'granted') throw new Error('Notices are blocked in this browser.');
          }
          var registration = await settingsPushRegistration();
          if (!registration) throw new Error('The offline worker is not ready yet. Try again in a moment.');
          var key = await api('/api/push/key');
          var publicKey = (key && (key.publicKey || key.public_key)) || '';
          if (!publicKey) throw new Error('Notices are off on this server.');
          var existing = await registration.pushManager.getSubscription();
          var subscription =
            existing ||
            (await registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: settingsPushKeyBytes(publicKey),
            }));
          await api('/api/push/subscribe', { method: 'POST', body: subscription.toJSON() });
          try {
            localStorage.removeItem('cove.push.off');
          } catch (storageError) {
            /* optional */
          }
          showSettingsAlert('notice', 'Notices on for this device.');
        } else {
          try {
            localStorage.setItem('cove.push.off', '1');
          } catch (storageError) {
            /* optional */
          }
          var current = await settingsPushRegistration();
          if (current) {
            var active = await current.pushManager.getSubscription();
            if (active) {
              await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: active.endpoint } }).catch(function () {});
              await active.unsubscribe();
            }
          }
          showSettingsAlert('notice', 'Notices off.');
        }
      } catch (error) {
        showSettingsAlert('error', error.message || 'Could not change notices.');
      } finally {
        renderSettingsPushButton();
      }
    }

    function renderSettingsNotifications() {
      var noticeButton = $('[data-settings-notices-toggle]');
      if (noticeButton) {
        var on = noticesEnabled();
        noticeButton.setAttribute('aria-pressed', on ? 'true' : 'false');
        noticeButton.textContent = on ? 'Desktop notices on' : 'Desktop notices off';
      }
      renderSettingsPushButton();
      var master = $('[data-settings-sounds-master]');
      if (master) master.checked = settingsSoundOn();
      var list = $('[data-settings-sound-list]');
      if (list && !list.getAttribute('data-built')) {
        list.setAttribute('data-built', '1');
        SETTINGS_SOUNDS.forEach(function (entry) {
          var row = el('div', 'settings-sound-row');
          var label = el('label', 'settings-sound-label');
          var input = document.createElement('input');
          input.type = 'checkbox';
          input.setAttribute('data-settings-sound', entry.id);
          label.appendChild(input);
          label.appendChild(document.createTextNode(' ' + entry.label));
          var play = el('button', 'button ghost small', 'Play');
          play.type = 'button';
          play.setAttribute('data-settings-sound-play', entry.id);
          play.setAttribute('aria-label', 'Play ' + entry.label.toLowerCase());
          row.appendChild(label);
          row.appendChild(play);
          list.appendChild(row);
        });
      }
      $all('[data-settings-sound]').forEach(function (input) {
        var name = input.getAttribute('data-settings-sound');
        input.checked = settingsSoundChoice(name);
        input.disabled = !settingsSoundOn();
      });
    }

    function renderSettingsLegal() {
      var version = $('[data-settings-version]');
      if (!version) return;
      var config = state.settingsConfig || {};
      version.textContent = config.desktop_version ? config.desktop_version : '';
    }

    async function loadSettingsConfig() {
      try {
        var config = await api('/api/config');
        state.settingsConfig = config && typeof config === 'object' ? config : {};
      } catch (error) {
        state.settingsConfig = {};
      }
      renderSettingsLegal();
    }

    function settingsVoicePref(key, fallback) {
      try {
        var value = localStorage.getItem('cove.voice.' + key);
        return value === null ? fallback : value;
      } catch (error) {
        return fallback;
      }
    }

    function setSettingsVoicePref(key, value) {
      try {
        localStorage.setItem('cove.voice.' + key, String(value));
      } catch (error) {
        /* optional */
      }
    }

    function voiceAudioConstraints() {
      var micId = settingsVoicePref('mic', '');
      var suppression = settingsVoicePref('suppression', 'on') !== 'off';
      var gate = settingsVoicePref('gate', 'on') !== 'off';
      return {
        echoCancellation: true,
        noiseSuppression: suppression || gate,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: { ideal: 48000 },
        deviceId: micId ? { ideal: micId } : undefined,
      };
    }

    function voiceBitrateKbps() {
      var value = Number(settingsVoicePref('bitrate', '64'));
      return [32, 48, 64, 96].indexOf(value) >= 0 ? value : 64;
    }

    function tuneVoiceSender(sender) {
      try {
        if (!sender || typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return;
        var kbps = voiceBitrateKbps();
        var params = sender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        params.encodings.forEach(function (encoding) {
          encoding.maxBitrate = kbps * 1000;
          encoding.priority = 'high';
          encoding.networkPriority = 'high';
        });
        var applied = sender.setParameters(params);
        if (applied && applied.catch) applied.catch(function () {});
      } catch (error) {
        /* bitrate is best effort */
      }
    }

    function applyVoiceOutput(audio) {
      try {
        if (!audio || typeof audio.setSinkId !== 'function') return;
        var sink = settingsVoicePref('speaker', '');
        var applied = audio.setSinkId(sink || '');
        if (applied && applied.catch) applied.catch(function () {});
      } catch (error) {
        /* speaker choice needs permission on some browsers */
      }
    }

    function wireVoicePushToTalk() {
      if (typeof document === 'undefined') return;
      function listeningTarget(target) {
        if (!target || !target.tagName) return false;
        var tag = target.tagName.toLowerCase();
        return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable === true;
      }
      document.addEventListener('keydown', function (event) {
        if (event.code !== 'Space' || listeningTarget(event.target)) return;
        if (!state.voice || !state.voice.roomId) return;
        if (settingsVoicePref('ptt', 'off') !== 'on') return;
        event.preventDefault();
        if (!event.repeat) setVoiceMuted(false);
      });
      document.addEventListener('keyup', function (event) {
        if (event.code !== 'Space' || listeningTarget(event.target)) return;
        if (!state.voice || !state.voice.roomId) return;
        if (settingsVoicePref('ptt', 'off') !== 'on') return;
        event.preventDefault();
        setVoiceMuted(true);
      });
      window.addEventListener('blur', function () {
        if (!state.voice || !state.voice.roomId) return;
        if (settingsVoicePref('ptt', 'off') === 'on' && !state.voice.muted) setVoiceMuted(true);
      });
    }

    function renderSettingsVoice() {
      var gate = $('[data-settings-voice-gate]');
      var suppression = $('[data-settings-voice-suppression]');
      var ptt = $('[data-settings-voice-ptt]');
      var bitrate = $('[data-settings-voice-bitrate]');
      if (gate) gate.checked = settingsVoicePref('gate', 'on') !== 'off';
      if (suppression) suppression.checked = settingsVoicePref('suppression', 'on') !== 'off';
      if (ptt) ptt.checked = settingsVoicePref('ptt', 'off') === 'on';
      if (bitrate) bitrate.value = String(voiceBitrateKbps());
      var mic = $('[data-settings-mic]');
      var speaker = $('[data-settings-speaker]');
      if (mic) mic.value = settingsVoicePref('mic', '');
      if (speaker) speaker.value = settingsVoicePref('speaker', '');
    }

    async function loadSettingsVoiceDevices() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
      try {
        var devices = await navigator.mediaDevices.enumerateDevices();
        var inputs = devices.filter(function (device) {
          return device.kind === 'audioinput';
        });
        var outputs = devices.filter(function (device) {
          return device.kind === 'audiooutput';
        });
        var mic = $('[data-settings-mic]');
        var speaker = $('[data-settings-speaker]');
        if (mic) {
          var micValue = settingsVoicePref('mic', '');
          mic.textContent = '';
          var micDefault = el('option', '', 'System default');
          micDefault.value = '';
          mic.appendChild(micDefault);
          inputs.forEach(function (device, index) {
            var option = el('option', '', device.label || 'Microphone ' + (index + 1));
            option.value = device.deviceId || '';
            mic.appendChild(option);
          });
          mic.value = micValue;
        }
        if (speaker) {
          var speakerValue = settingsVoicePref('speaker', '');
          speaker.textContent = '';
          var speakerDefault = el('option', '', 'System default');
          speakerDefault.value = '';
          speaker.appendChild(speakerDefault);
          outputs.forEach(function (device, index) {
            var option = el('option', '', device.label || 'Speaker ' + (index + 1));
            option.value = device.deviceId || '';
            speaker.appendChild(option);
          });
          speaker.value = speakerValue;
          speaker.disabled = !outputs.length;
        }
      } catch (error) {
        /* device names need permission */
      }
    }

    function stopSettingsMic() {
      var mic = state.settingsMic;
      if (!mic) return;
      if (mic.frame) {
        window.cancelAnimationFrame(mic.frame);
        mic.frame = 0;
      }
      if (mic.stream) {
        mic.stream.getTracks().forEach(function (track) {
          track.stop();
        });
      }
      if (mic.ctx) {
        try {
          mic.ctx.close();
        } catch (error) {
          /* already closed */
        }
      }
      state.settingsMic = { stream: null, ctx: null, frame: 0 };
      var meter = $('[data-settings-mic-meter]');
      if (meter) {
        meter.textContent = '';
        meter.setAttribute('aria-valuenow', '0');
      }
      var button = $('[data-settings-mic-start]');
      if (button) button.textContent = 'Start test';
      var status = $('[data-settings-mic-status]');
      if (status) status.textContent = 'Press start, then speak.';
    }

    async function startSettingsMic() {
      if (state.settingsMic && state.settingsMic.stream) {
        stopSettingsMic();
        return;
      }
      var status = $('[data-settings-mic-status]');
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if (status) status.textContent = 'This browser cannot open a microphone.';
        return;
      }
      var button = $('[data-settings-mic-start]');
      if (button) {
        button.disabled = true;
        button.textContent = 'Starting…';
      }
      var micId = ($('[data-settings-mic]') && $('[data-settings-mic]').value) || '';
      var suppression = settingsVoicePref('suppression', 'on') !== 'off';
      try {
        var stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: suppression,
            autoGainControl: true,
            deviceId: micId ? { ideal: micId } : undefined,
          },
          video: false,
        });
        var Ctor = window.AudioContext || window.webkitAudioContext;
        var ctx = new Ctor();
        var source = ctx.createMediaStreamSource(stream);
        var analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.4;
        source.connect(analyser);
        if (ctx.state === 'suspended' && ctx.resume) ctx.resume().catch(function () {});
        var meter = $('[data-settings-mic-meter]');
        var bars = [];
        if (meter) {
          meter.textContent = '';
          for (var i = 0; i < 22; i += 1) {
            var bar = el('span', 'settings-mic-bar');
            bar.style.height = 6 + Math.round((i / 21) * 16) + 'px';
            meter.appendChild(bar);
            bars.push(bar);
          }
        }
        var buffer = new Uint8Array(analyser.fftSize);
        var smooth = 0;
        var micState = { stream: stream, ctx: ctx, frame: 0 };
        state.settingsMic = micState;
        var tick = function () {
          analyser.getByteTimeDomainData(buffer);
          var sum = 0;
          for (var j = 0; j < buffer.length; j += 1) {
            var value = (buffer[j] - 128) / 128;
            sum += value * value;
          }
          var rms = Math.sqrt(sum / buffer.length);
          var scaled = Math.min(1, Math.pow(rms / 0.22, 0.65));
          smooth = scaled > smooth ? scaled : smooth * 0.8 + scaled * 0.2;
          var lit = Math.round(smooth * 22);
          bars.forEach(function (node, index) {
            var on = index < lit;
            node.style.background = on
              ? index > 18
                ? '#f3c567'
                : 'var(--accent)'
              : 'var(--bg-input)';
          });
          if (meter) meter.setAttribute('aria-valuenow', String(Math.round(smooth * 100)));
          if (status) {
            status.textContent =
              smooth < 0.02
                ? 'Quiet. Speak, or move closer to the mic.'
                : smooth > 0.88
                  ? 'Very loud. Lower the input or move back a little.'
                  : 'Good. Your voice comes through.';
          }
          micState.frame = window.requestAnimationFrame(tick);
        };
        tick();
        if (button) {
          button.disabled = false;
          button.textContent = 'Stop test';
        }
      } catch (error) {
        var name = error && error.name ? error.name : '';
        var message =
          name === 'NotAllowedError' || name === 'SecurityError'
            ? 'The browser blocked the microphone. Allow it for Cove, then try again.'
            : name === 'NotFoundError'
              ? 'No microphone found. Plug one in, then try again.'
              : 'Could not open the microphone.';
        if (status) status.textContent = message;
        if (button) {
          button.disabled = false;
          button.textContent = 'Start test';
        }
      }
    }

    function renderSettingsPictures() {
      var user = state.user || {};
      var entries = [
        { kind: 'avatar', url: user.avatarUrl || '', color: user.avatarColor },
        { kind: 'banner', url: user.bannerUrl || '', color: user.accent || user.avatarColor },
      ];
      entries.forEach(function (entry) {
        var preview = $('[data-settings-' + entry.kind + '-preview]');
        if (!preview) return;
        preview.textContent = '';
        preview.style.background = safeColor(entry.color);
        if (entry.url) {
          var image = el('img');
          image.alt = '';
          image.src = safeUrl(entry.url);
          preview.appendChild(image);
        } else {
          preview.appendChild(document.createTextNode(initialOf(memberLabel(user) || user.username || 'User')));
        }
        var remove = $('[data-settings-profile-remove="' + entry.kind + '"]');
        if (remove) remove.hidden = !entry.url;
        var upload = $('[data-settings-profile-upload="' + entry.kind + '"]');
        if (upload) upload.textContent = entry.url ? 'Change' : 'Upload';
      });
    }

    function renderSettingsAppearance() {
      var appearance = settingsAppearance();
      var form = $('[data-settings-appearance]');
      if (form && form.elements.theme) form.elements.theme.value = appearance.theme;
      var preview = $('[data-settings-background-preview]');
      if (preview) {
        var url = safeBackgroundUrl(appearance.customUrl);
        preview.hidden = !url;
        preview.style.backgroundImage = url ? 'url("' + url + '")' : '';
      }
      var remove = $('[data-settings-background-remove]');
      if (remove) remove.hidden = !appearance.customUrl;
      var link = $('[data-settings-background-link]');
      if (link && document.activeElement !== link) link.value = appearance.customUrl;
      var dim = $('[data-settings-background-dim]');
      if (dim) dim.value = String(appearance.dim);
      var label = $('[data-settings-background-dim-label]');
      if (label) label.textContent = appearance.dim + '%';
    }

    function renderSettingsAccount() {
      var user = state.user || {};
      var current = user.email || '';
      var pending = user.pendingEmail || '';
      var status = $('[data-settings-email-status]');
      if (status) {
        status.textContent = current
          ? current + (user.emailVerified ? ' · verified' : ' · not verified')
          : 'Add an email for reset codes, or make account recovery codes below.';
      }
      var request = $('[data-settings-email-form]');
      var verify = $('[data-settings-email-verify]');
      if (request) request.hidden = Boolean(pending);
      if (verify) verify.hidden = !pending;
      var label = $('[data-settings-email-label]');
      if (label) label.textContent = current ? 'New email' : 'Email';
      var emailInput = $('[data-settings-email-form] input[name="email"]');
      if (emailInput && document.activeElement !== emailInput) emailInput.value = pending || current;
      var submit = $('[data-settings-email-submit]');
      if (submit) {
        submit.disabled = false;
        submit.textContent = current ? 'Change email' : 'Add email';
      }
      var emailCode = $('[data-settings-email-code]');
      if (emailCode) emailCode.hidden = !user.twoFactorEnabled;
      var emailCodeInput = $('[data-settings-email-auth-code]');
      if (emailCodeInput) emailCodeInput.required = Boolean(user.twoFactorEnabled);
      var passwordCode = $('[data-settings-password-code]');
      if (passwordCode) passwordCode.hidden = !user.twoFactorEnabled;
      var passwordCodeInput = $('[data-settings-password-code] input');
      if (passwordCodeInput) passwordCodeInput.required = Boolean(user.twoFactorEnabled);
      var recoveryCode = $('[data-settings-recovery-code]');
      if (recoveryCode) recoveryCode.hidden = !user.twoFactorEnabled;
      var recoveryCodeInput = $('[data-settings-recovery-code] input');
      if (recoveryCodeInput) recoveryCodeInput.required = Boolean(user.twoFactorEnabled);
      var pendingLabel = $('[data-settings-email-pending]');
      if (pendingLabel) pendingLabel.textContent = pending;
      var verifyCode = $('[data-settings-email-verify-code]');
      var verifySubmit = $('[data-settings-email-verify-submit]');
      if (verifySubmit) {
        var codeValue = verifyCode ? String(verifyCode.value || '').replace(/\D/g, '').slice(0, 6) : '';
        if (verifyCode && verifyCode.value !== codeValue) verifyCode.value = codeValue;
        verifySubmit.disabled = codeValue.length !== 6;
      }
      var notice = $('[data-settings-email-notice]');
      if (notice) {
        notice.hidden = !state.settingsEmailNotice;
        notice.textContent = state.settingsEmailNotice || '';
      }
    }

    function renderSettingsRecovery() {
      var status = $('[data-settings-recovery-status]');
      if (status) {
        if (state.settingsRecoveryError) {
          status.textContent = state.settingsRecoveryError;
        } else if (!state.settingsRecovery) {
          status.textContent = 'Loading recovery codes…';
        } else {
          var count = Number(state.settingsRecovery.count || 0);
          var made = formatTime(state.settingsRecovery.createdAt);
          status.textContent =
            count > 0
              ? 'You have ' + count + ' unused recovery code' + (count === 1 ? '' : 's') + (made ? ' (made ' + made + ').' : '.')
              : 'No recovery codes yet. Make a set to sign in if you lose your authenticator.';
        }
      }
      var box = $('[data-settings-recovery-codes]');
      if (!box) return;
      box.textContent = '';
      var codes = Array.isArray(state.settingsRecoveryCodes) ? state.settingsRecoveryCodes : [];
      box.hidden = !codes.length;
      codes.forEach(function (code) {
        box.appendChild(el('code', '', code));
      });
    }

    function renderSettings2fa() {
      var user = state.user || {};
      var status = $('[data-settings-2fa-status]');
      var body = $('[data-settings-2fa-body]');
      if (!body) return;
      body.textContent = '';
      var enabled = Boolean(user.twoFactorEnabled);
      if (status) {
        status.textContent = enabled
          ? 'Two-factor is on. Signing in needs your password and a code from your authenticator app.'
          : 'Two-factor is off. Add a code from an authenticator app to protect your account.';
      }
      if (enabled) {
        var disableForm = el('form', 'settings-form settings-form-first');
        disableForm.setAttribute('data-settings-2fa-disable', '');
        var passField = el('div', 'field');
        var passLabel = el('label', '', 'Your password');
        passLabel.setAttribute('for', 'settings-2fa-disable-password');
        var passInput = document.createElement('input');
        passInput.id = 'settings-2fa-disable-password';
        passInput.name = 'password';
        passInput.type = 'password';
        passInput.autocomplete = 'current-password';
        passInput.maxLength = 200;
        passInput.required = true;
        passField.appendChild(passLabel);
        passField.appendChild(passInput);
        var codeField = el('div', 'field');
        var codeLabel = el('label', '', 'Authenticator code');
        codeLabel.setAttribute('for', 'settings-2fa-disable-code');
        var codeInput = document.createElement('input');
        codeInput.id = 'settings-2fa-disable-code';
        codeInput.name = 'code';
        codeInput.type = 'text';
        codeInput.inputMode = 'numeric';
        codeInput.autocomplete = 'one-time-code';
        codeInput.maxLength = 32;
        codeInput.required = true;
        codeField.appendChild(codeLabel);
        codeField.appendChild(codeInput);
        var disableButton = el('button', 'button', 'Turn off two-factor');
        disableButton.type = 'submit';
        disableForm.appendChild(passField);
        disableForm.appendChild(codeField);
        disableForm.appendChild(disableButton);
        body.appendChild(disableForm);
        disableForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (state.settings2faBusy) return;
          state.settings2faBusy = true;
          disableButton.disabled = true;
          disableButton.textContent = 'Saving…';
          showSettingsAlert('notice', '');
          try {
            await api('/api/2fa/disable', {
              method: 'POST',
              body: { password: passInput.value || '', code: codeInput.value.trim() },
            });
            mergeAccountUser({ twoFactorEnabled: false });
            state.settings2faSetup = null;
            renderSettingsAccount();
            renderSettings2fa();
            showSettingsAlert('notice', 'Two-factor is off.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not turn two-factor off.');
            disableButton.disabled = false;
            disableButton.textContent = 'Turn off two-factor';
          } finally {
            state.settings2faBusy = false;
          }
        });
        return;
      }
      if (!state.settings2faSetup) {
        var setupForm = el('form', 'settings-form settings-form-first');
        setupForm.setAttribute('data-settings-2fa-setup', '');
        var setupField = el('div', 'field');
        var setupLabel = el('label', '', 'Your password');
        setupLabel.setAttribute('for', 'settings-2fa-setup-password');
        var setupInput = document.createElement('input');
        setupInput.id = 'settings-2fa-setup-password';
        setupInput.name = 'password';
        setupInput.type = 'password';
        setupInput.autocomplete = 'current-password';
        setupInput.maxLength = 200;
        setupInput.required = true;
        setupField.appendChild(setupLabel);
        setupField.appendChild(setupInput);
        var setupButton = el('button', 'button', 'Start setup');
        setupButton.type = 'submit';
        setupForm.appendChild(setupField);
        setupForm.appendChild(setupButton);
        body.appendChild(setupForm);
        setupForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (state.settings2faBusy) return;
          state.settings2faBusy = true;
          setupButton.disabled = true;
          setupButton.textContent = 'Starting…';
          showSettingsAlert('notice', '');
          try {
            var result = await api('/api/2fa/setup', {
              method: 'POST',
              body: { password: setupInput.value || '' },
            });
            state.settings2faSetup = result || null;
            renderSettings2fa();
            showSettingsAlert('notice', 'Enter the secret in your authenticator app, then type a code.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not start two-factor setup.');
            setupButton.disabled = false;
            setupButton.textContent = 'Start setup';
          } finally {
            state.settings2faBusy = false;
          }
        });
        return;
      }
      var setup = state.settings2faSetup;
      body.appendChild(el('p', 'settings-help', 'Enter this secret in your authenticator app, then type the 6-digit code.'));
      body.appendChild(el('code', 'settings-secret', setup.secret || ''));
      if (typeof setup.otpauthUrl === 'string' && setup.otpauthUrl.indexOf('otpauth://') === 0) {
        var authLink = el('a', 'button secondary small', 'Open in authenticator app');
        authLink.href = setup.otpauthUrl;
        authLink.target = '_blank';
        authLink.rel = 'noopener';
        authLink.style.marginTop = '8px';
        authLink.style.display = 'inline-flex';
        body.appendChild(authLink);
      }
      if (Array.isArray(setup.recoveryCodes) && setup.recoveryCodes.length) {
        body.appendChild(el('p', 'settings-help', 'Keep these recovery codes somewhere safe. Each works once.'));
        var setupCodes = el('div', 'settings-codes');
        setup.recoveryCodes.forEach(function (code) {
          setupCodes.appendChild(el('code', '', code));
        });
        body.appendChild(setupCodes);
      }
      var enableForm = el('form', 'settings-form settings-form-first');
      enableForm.setAttribute('data-settings-2fa-enable', '');
      var enableField = el('div', 'field');
      var enableLabel = el('label', '', '6-digit code');
      enableLabel.setAttribute('for', 'settings-2fa-enable-code');
      var enableInput = document.createElement('input');
      enableInput.id = 'settings-2fa-enable-code';
      enableInput.name = 'code';
      enableInput.type = 'text';
      enableInput.inputMode = 'numeric';
      enableInput.autocomplete = 'one-time-code';
      enableInput.maxLength = 6;
      enableInput.required = true;
      enableField.appendChild(enableLabel);
      enableField.appendChild(enableInput);
      var enableActions = el('div', 'settings-inline-actions');
      var enableButton = el('button', 'button', 'Turn on two-factor');
      enableButton.type = 'submit';
      enableButton.disabled = true;
      var cancelButton = el('button', 'button ghost', 'Cancel');
      cancelButton.type = 'button';
      cancelButton.addEventListener('click', function () {
        if (state.settings2faBusy) return;
        state.settings2faSetup = null;
        renderSettings2fa();
        showSettingsAlert('notice', '');
      });
      enableActions.appendChild(enableButton);
      enableActions.appendChild(cancelButton);
      enableForm.appendChild(enableField);
      enableForm.appendChild(enableActions);
      body.appendChild(enableForm);
      enableInput.addEventListener('input', function () {
        var clean = String(enableInput.value || '').replace(/\D/g, '').slice(0, 6);
        if (enableInput.value !== clean) enableInput.value = clean;
        enableButton.disabled = state.settings2faBusy || clean.length !== 6;
      });
      enableForm.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (state.settings2faBusy) return;
        var clean = String(enableInput.value || '').replace(/\D/g, '').slice(0, 6);
        if (clean.length !== 6) {
          showSettingsAlert('error', 'Type the 6-digit code from your app.');
          return;
        }
        state.settings2faBusy = true;
        enableButton.disabled = true;
        enableButton.textContent = 'Turning on…';
        showSettingsAlert('notice', '');
        try {
          await api('/api/2fa/enable', { method: 'POST', body: { code: clean } });
          mergeAccountUser({ twoFactorEnabled: true });
          state.settings2faSetup = null;
          renderSettingsAccount();
          renderSettings2fa();
          showSettingsAlert('notice', 'Two-factor is on.');
        } catch (error) {
          showSettingsAlert('error', error.message || 'Could not turn two-factor on.');
          enableButton.disabled = false;
          enableButton.textContent = 'Turn on two-factor';
        } finally {
          state.settings2faBusy = false;
        }
      });
    }

    function renderSettingsDevices() {
      var container = $('[data-settings-devices]');
      if (!container) return;
      container.textContent = '';
      var othersButton = $('[data-settings-revoke-others]');
      var loginBox = $('[data-settings-logins]');
      if (loginBox) loginBox.textContent = '';
      if (state.settingsDevicesError) {
        container.appendChild(el('div', 'settings-error', state.settingsDevicesError));
        var retry = el('button', 'button ghost small', 'Try again');
        retry.type = 'button';
        retry.setAttribute('data-settings-retry-sessions', '');
        retry.style.marginTop = '8px';
        container.appendChild(retry);
        if (othersButton) othersButton.hidden = true;
        if (loginBox) loginBox.appendChild(el('p', 'settings-help', 'Could not load recent sign-ins.'));
        return;
      }
      if (!state.settingsDevices) {
        container.appendChild(el('p', 'settings-help', 'Loading devices…'));
        if (othersButton) othersButton.hidden = true;
        if (loginBox) loginBox.appendChild(el('p', 'settings-help', 'Loading…'));
        return;
      }
      var sessions = Array.isArray(state.settingsDevices.sessions) ? state.settingsDevices.sessions : [];
      var logins = Array.isArray(state.settingsDevices.logins) ? state.settingsDevices.logins : [];
      if (!sessions.length) container.appendChild(el('p', 'settings-help', 'No signed-in devices found.'));
      var others = 0;
      sessions.forEach(function (session) {
        if (!session.current) others += 1;
        var row = el('div', 'settings-device');
        var info = el('div', 'settings-device-info');
        var name = el('div', 'settings-device-name', session.device || 'Unknown device');
        if (session.current) name.appendChild(el('span', 'settings-device-badge', 'This device'));
        info.appendChild(name);
        info.appendChild(
          el(
            'div',
            'settings-device-meta',
            'Signed in ' + (formatTime(session.createdAt) || 'unknown') + ' · Last active ' + (formatTime(session.lastSeenAt) || 'unknown'),
          ),
        );
        row.appendChild(info);
        if (!session.current) {
          var button = el('button', 'button ghost small', state.settingsDevicesBusy ? 'Signing out…' : 'Sign out');
          button.type = 'button';
          button.disabled = state.settingsDevicesBusy;
          button.setAttribute('data-settings-revoke-session', session.id || '');
          row.appendChild(button);
        }
        container.appendChild(row);
      });
      if (othersButton) {
        othersButton.hidden = others === 0;
        othersButton.disabled = state.settingsDevicesBusy;
        othersButton.textContent = state.settingsDevicesBusy ? 'Signing out…' : 'Sign out all other devices';
      }
      if (loginBox) {
        if (!logins.length) loginBox.appendChild(el('p', 'settings-help', 'No recent sign-ins.'));
        else {
          var list = el('ul', 'settings-device-list');
          logins.slice(0, 5).forEach(function (login) {
            list.appendChild(el('li', '', (login.device || 'Unknown device') + ' · ' + (formatTime(login.at) || 'unknown')));
          });
          loginBox.appendChild(list);
        }
      }
    }

    function selectSettingsTab(tab) {
      var names = [
        'profile',
        'appearance',
        'account',
        'notifications',
        'privacy',
        'developer',
        'legal',
        'devices',
        'data',
      ];
      if (names.indexOf(tab) === -1) tab = 'profile';
      state.settingsTab = tab;
      var modal = $('[data-settings-modal]');
      if (!modal) return;
      $all('[data-settings-tab]', modal).forEach(function (button) {
        var active = button.getAttribute('data-settings-tab') === tab;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      $all('[data-settings-section]', modal).forEach(function (section) {
        section.hidden = section.getAttribute('data-settings-section') !== tab;
      });
    }

    async function loadSettingsRecovery(request) {
      state.settingsRecoveryError = '';
      try {
        var data = await api('/api/me/recovery-codes');
        if (request !== state.settingsRequest) return;
        state.settingsRecovery = data && typeof data === 'object' ? data : {};
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        if (request !== state.settingsRequest) return;
        state.settingsRecoveryError = error.message || 'Could not load recovery codes.';
      }
      if (request === state.settingsRequest) renderSettingsRecovery();
    }

    async function loadSettingsSessions(request) {
      state.settingsDevicesError = '';
      if (request === state.settingsRequest) {
        state.settingsDevices = null;
        renderSettingsDevices();
      }
      try {
        var data = await api('/api/account/sessions');
        if (request !== state.settingsRequest) return;
        state.settingsDevices = data && typeof data === 'object' ? data : {};
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        if (request !== state.settingsRequest) return;
        state.settingsDevicesError = error.message || 'Could not load your devices.';
      }
      if (request === state.settingsRequest) renderSettingsDevices();
    }

    async function loadSettingsData(request) {
      loadSettingsBilling();
      loadSettingsBlocked();
      loadMyReports();
      loadSettingsConfig();
      loadSettingsVoiceDevices();
      try {
        var data = await api('/api/me');
        if (request !== state.settingsRequest) return;
        if (data && data.user) mergeAccountUser(data.user);
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
      }
      if (request !== state.settingsRequest) return;
      renderSettingsPictures();
      renderSettingsAccount();
      renderSettings2fa();
      loadSettingsRecovery(request);
      loadSettingsSessions(request);
    }

    async function persistAppearance(next, message) {
      var appearance = {
        theme: next.theme || 'midnight',
        customUrl: safeBackgroundUrl(next.customUrl) || '',
        dim: Math.max(0, Math.min(80, Math.round(Number(next.dim) || 38))),
      };
      var result = await api('/api/account/appearance', {
        method: 'PUT',
        body: { appearance: appearance },
      });
      state.appearance = (result && result.appearance) || appearance;
      applyAppearance(state.appearance);
      renderSettingsAppearance();
      if (message) showSettingsAlert('notice', message);
    }

    function openSettings(tab) {
      var modal = $('[data-settings-modal]');
      if (!modal || !state.user) return;
      state.settingsRequest += 1;
      state.settingsEmailNotice = '';
      state.settingsDeleteOpen = false;
      state.settingsRecovery = null;
      state.settingsRecoveryError = '';
      state.settingsRecoveryCodes = null;
      state.settings2faSetup = null;
      state.settingsDevices = null;
      state.settingsDevicesError = '';
      state.settingsBilling = null;
      state.settingsBillingError = '';
      state.settingsBillingBusy = '';
      state.settingsBillingNotice = '';
      state.settingsBlocked = null;
      state.settingsBlockedError = '';
      state.settingsBlockedBusy = '';
      state.myReports = null;
      state.myReportsError = '';
      stopSettingsMic();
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
      var picker = $('[data-settings-accent-picker]', modal);
      if (picker) picker.value = sixDigitHex(user.accent || user.avatarColor || '#8b7cf6');
      var deleteForm = $('[data-settings-delete-form]', modal);
      if (deleteForm) deleteForm.reset();
      var deleteFormBox = $('[data-settings-delete-form]', modal);
      if (deleteFormBox) deleteFormBox.hidden = true;
      var deleteToggle = $('[data-settings-delete-toggle]', modal);
      if (deleteToggle) deleteToggle.textContent = 'Delete account';
      var deleteSubmit = $('[data-settings-delete-submit]', modal);
      if (deleteSubmit) deleteSubmit.disabled = true;
      renderSettingsPictures();
      renderSettingsAppearance();
      renderSettingsAccount();
      renderSettingsBilling();
      renderSettingsBlocked();
      renderMyReports();
      renderSettingsLegal();
      renderSettingsVoice();
      renderSettingsNotifications();
      renderSettings2fa();
      renderSettingsRecovery();
      renderSettingsDevices();
      selectSettingsTab(tab || 'profile');
      showSettingsAlert('notice', '');
      modal.hidden = false;
      loadSettingsData(state.settingsRequest);
    }

    function closeSettings() {
      stopSettingsMic();
      var modal = $('[data-settings-modal]');
      if (modal) modal.hidden = true;
      state.settingsRequest += 1;
      state.settings2faSetup = null;
      renderWelcomeScreen();
    }

    function showGuildAlert(kind, message) {
      var box = $('[data-guild-alert]');
      if (!box) return;
      box.className = 'auth-alert ' + kind;
      box.textContent = message || '';
      box.hidden = !message;
    }

    function openGuildModal() {
      var modal = $('[data-guild-modal]');
      if (!modal) return;
      var createForm = $('[data-guild-create]', modal);
      if (createForm) createForm.reset();
      var joinForm = $('[data-guild-join]', modal);
      if (joinForm) joinForm.reset();
      var channelForm = $('[data-guild-channel-create]', modal);
      if (channelForm) channelForm.reset();
      var result = $('[data-guild-invite-result]', modal);
      if (result) result.hidden = true;
      var link = $('[data-guild-invite-link]', modal);
      if (link) link.value = '';
      var guild = activeGuild();
      var manage = $('[data-guild-manage]', modal);
      if (manage) manage.hidden = !guild;
      var renameForm = $('[data-guild-rename]', modal);
      if (renameForm) {
        renameForm.hidden = !guild || !memberHasPermission(guild, 'manageGuild');
      }
      if (channelForm) {
        channelForm.hidden = !guild || !memberHasPermission(guild, 'manageChannels');
      }
      var inviteSection = $('[data-guild-invite-section]', modal);
      if (inviteSection) {
        inviteSection.hidden = !guild || !memberHasPermission(guild, 'createInvites');
      }
      if (guild) {
        var renameName = $('[data-guild-rename] input[name="name"]', modal);
        if (renameName) renameName.value = guild.name || '';
      }
      showGuildAlert('notice', '');
      modal.hidden = false;
      var first = $('[data-guild-create] input[name="name"]', modal);
      if (first && !guild) first.focus();
    }

    function closeGuildModal() {
      var modal = $('[data-guild-modal]');
      if (modal) modal.hidden = true;
      renderWelcomeScreen();
    }

    var ROLE_PERMISSION_OPTIONS = [
      { id: 'sendMessages', label: 'Send messages' },
      { id: 'addReactions', label: 'Add reactions' },
      { id: 'createInvites', label: 'Create invites' },
      { id: 'manageChannels', label: 'Manage channels' },
      { id: 'mentionEveryone', label: 'Mention everyone' },
      { id: 'timeoutMembers', label: 'Timeout members' },
      { id: 'banMembers', label: 'Ban members' },
      { id: 'createPolls', label: 'Create polls' },
      { id: 'manageMessages', label: 'Manage messages' },
      { id: 'pinMessages', label: 'Pin messages' },
    ];
    var MEMBER_TIMEOUT_CHOICES = [
      { minutes: 60, label: '1 hour' },
      { minutes: 300, label: '5 hours' },
      { minutes: 1440, label: '1 day' },
      { minutes: 10080, label: '1 week' },
      { minutes: 40320, label: '4 weeks' },
    ];
    var AUTOMOD_KINDS = [
      { value: 'keyword', label: 'Keyword or phrase' },
      { value: 'invite', label: 'Invite links' },
      { value: 'mentions', label: 'Mass mentions' },
      { value: 'link', label: 'Any link' },
    ];
    var AUTOMOD_ACTIONS = [
      { value: 'block', label: 'Block the message' },
      { value: 'timeout', label: 'Block and time out' },
      { value: 'alert', label: 'Alert in the audit log only' },
    ];
    var AUTOMOD_TIMEOUTS = [
      { minutes: 60, label: '1 hour' },
      { minutes: 300, label: '5 hours' },
      { minutes: 1440, label: '1 day' },
      { minutes: 10080, label: '1 week' },
    ];
    var AUTOMOD_KIND_LABELS = {
      keyword: 'Keyword',
      invite: 'Invite links',
      mentions: 'Mass mentions',
      link: 'Links',
    };
    var AUTOMOD_ACTION_LABELS = {
      alert: 'Audit alert',
      block: 'Block',
      timeout: 'Block + timeout',
    };
    var AUDIT_ACTION_LABELS = {
      role_create: 'Role created',
      role_edit: 'Role edited',
      role_delete: 'Role deleted',
      role_update: 'Member role updated',
      roles_update: 'Member roles updated',
      ban: 'Member banned',
      unban: 'Member unbanned',
      kick: 'Member kicked',
      timeout: 'Member timed out',
      timeout_clear: 'Timeout cleared',
      nickname_update: 'Nickname updated',
      role_order: 'Role order updated',
    };

    function serverSettingsModalOpen() {
      var modal = $('[data-server-settings-modal]');
      return Boolean(modal && !modal.hidden);
    }

    function showServerSettingsAlert(kind, message) {
      var box = $('[data-server-settings-alert]');
      if (!box) return;
      box.className = 'auth-alert ' + kind;
      box.textContent = message || '';
      box.hidden = !message;
    }

    function memberCanManageRoles(guild) {
      if (!guild) return false;
      if (guild.role === 'owner') return true;
      if (state.user && guild.ownerId === state.user.id) return true;
      var members = guild.members || [];
      for (var i = 0; i < members.length; i += 1) {
        var member = members[i];
        if (!member || !state.user || member.id !== state.user.id) continue;
        if (member.role === 'owner') return true;
        return Array.isArray(member.permissions) && member.permissions.indexOf('manageRoles') !== -1;
      }
      return false;
    }

    function memberIsServerOwner(guild) {
      if (!guild) return false;
      if (guild.role === 'owner') return true;
      return Boolean(state.user && guild.ownerId === state.user.id);
    }

    function memberIsServerAdmin(guild) {
      if (!guild) return false;
      if (memberIsServerOwner(guild)) return true;
      return guild.role === 'admin';
    }

    function memberCanManageGuild(guild) {
      if (!guild) return false;
      if (memberIsServerAdmin(guild)) return true;
      return memberHasPermission(guild, 'manageGuild');
    }

    function serverSettingsTabAllowed(tab, guild) {
      if (!guild) return false;
      if (tab === 'roles') return memberCanManageRoles(guild);
      if (tab === 'automod') return memberIsServerAdmin(guild);
      if (tab === 'bans') return memberHasPermission(guild, 'banMembers');
      if (tab === 'audit') return memberHasPermission(guild, 'manageGuild');
      return true;
    }

    function serverSettingsField(labelText, input) {
      var field = el('label', 'server-settings-field');
      field.appendChild(el('span', '', labelText));
      field.appendChild(input);
      return field;
    }

    function serverSettingsCustomRoles(roles) {
      return (Array.isArray(roles) ? roles : []).filter(function (role) {
        return role && role.id !== 'owner' && role.id !== 'admin' && role.id !== 'member';
      });
    }

    function replaceGuildMember(guild, updated) {
      if (!guild || !updated || !updated.id) return;
      rememberAuthor(updated);
      var list = guild.members || [];
      var found = false;
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && list[i].id === updated.id) {
          list[i] = updated;
          found = true;
          break;
        }
      }
      if (!found) list.push(updated);
      guild.members = list;
      state.membersById[updated.id] = updated;
    }

    function removeGuildMember(guild, userId) {
      if (!guild) return;
      guild.members = (guild.members || []).filter(function (member) {
        return member && member.id !== userId;
      });
      delete state.membersById[userId];
    }

    function openServerSettings() {
      var modal = $('[data-server-settings-modal]');
      var guild = activeGuild();
      if (!modal || !guild || state.view !== 'guild') return;
      state.serverSettingsReturnFocus = document.activeElement;
      state.serverSettingsTab = 'overview';
      state.serverSettingsRoles = null;
      state.serverSettingsRolesError = '';
      state.serverSettingsBans = null;
      state.serverSettingsBansError = '';
      state.serverSettingsAudit = null;
      state.serverSettingsAuditError = '';
      state.serverSettingsEmojis = null;
      state.serverSettingsEmojisError = '';
      state.serverSettingsStickers = null;
      state.serverSettingsStickersError = '';
      state.serverSettingsSounds = null;
      state.serverSettingsSoundsError = '';
      state.serverSettingsOnboarding = null;
      state.serverSettingsOnboardingError = '';
      state.serverSettingsReview = null;
      state.serverSettingsReviewError = '';
      state.serverSettingsWelcome = null;
      state.serverSettingsWelcomeError = '';
      state.serverSettingsWebhooks = null;
      state.serverSettingsWebhooksError = '';
      state.serverSettingsWebhookUrl = '';
      state.serverSettingsEvents = null;
      state.serverSettingsEventsError = '';
      state.serverSettingsInvites = null;
      state.serverSettingsInvitesError = '';
      state.serverSettingsEmails = null;
      state.serverSettingsEmailsError = '';
      state.serverSettingsAutomod = null;
      state.serverSettingsAutomodError = '';
      state.serverSettingsMemberQuery = '';
      state.serverSettingsRoleEditing = null;
      state.serverRetentionDays = null;
      state.serverRetentionError = '';
      state.serverRetentionBusy = false;
      showServerSettingsAlert('notice', '');
      modal.hidden = false;
      renderServerSettings();
      var first = $('[data-server-settings-tab][aria-pressed="true"]', modal);
      if (first) first.focus();
      loadServerRetention();
    }

    function closeServerSettings() {
      var modal = $('[data-server-settings-modal]');
      if (!modal || modal.hidden) return;
      modal.hidden = true;
      state.serverRetentionRequest += 1;
      state.serverRetentionBusy = false;
      var target = state.serverSettingsReturnFocus;
      state.serverSettingsReturnFocus = null;
      if (target && target.isConnected && typeof target.focus === 'function') target.focus();
      renderWelcomeScreen();
    }

    function selectServerSettingsTab(tab) {
      var guild = activeGuild();
      if (!guild || !serverSettingsTabAllowed(tab, guild)) return;
      state.serverSettingsTab = tab;
      showServerSettingsAlert('notice', '');
      renderServerSettings();
      if (tab === 'overview') {
        if (!state.serverRetentionBusy) loadServerRetention();
      } else if (tab === 'roles') loadServerSettingsRoles();
      else if (tab === 'emoji') loadServerSettingsEmojis();
      else if (tab === 'stickers') loadServerSettingsStickers();
      else if (tab === 'soundboard') loadServerSettingsSounds();
      else if (tab === 'onboarding') {
        loadServerSettingsOnboarding();
        if (memberCanManageGuild(guild)) loadServerSettingsReview();
      } else if (tab === 'welcome') loadServerSettingsWelcome();
      else if (tab === 'webhooks') loadServerSettingsWebhooks();
      else if (tab === 'events') loadServerSettingsEvents();
      else if (tab === 'automod') loadServerSettingsAutomod();
      else if (tab === 'bans') loadServerSettingsBans();
      else if (tab === 'audit') loadServerSettingsAudit();
      else if (tab === 'invites') loadServerSettingsInvites();
    }

    function renderServerSettings() {
      var modal = $('[data-server-settings-modal]');
      if (!modal || modal.hidden) return;
      var guild = activeGuild();
      if (!guild) {
        closeServerSettings();
        return;
      }
      var title = $('[data-server-settings-title]', modal);
      if (title) title.textContent = guild.name || 'Server';
      if (!serverSettingsTabAllowed(state.serverSettingsTab, guild)) {
        state.serverSettingsTab = 'overview';
      }
      $all('[data-server-settings-tab]', modal).forEach(function (button) {
        var tab = button.getAttribute('data-server-settings-tab');
        var allowed = serverSettingsTabAllowed(tab, guild);
        button.hidden = !allowed;
        var active = allowed && tab === state.serverSettingsTab;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      var content = $('[data-server-settings-content]', modal);
      if (!content) return;
      content.textContent = '';
      if (state.serverSettingsTab === 'roles') renderServerSettingsRoles(content, guild);
      else if (state.serverSettingsTab === 'emoji') renderServerSettingsEmojis(content, guild);
      else if (state.serverSettingsTab === 'stickers') renderServerSettingsStickers(content, guild);
      else if (state.serverSettingsTab === 'soundboard') renderServerSettingsSounds(content, guild);
      else if (state.serverSettingsTab === 'onboarding') renderServerSettingsOnboarding(content, guild);
      else if (state.serverSettingsTab === 'welcome') renderServerSettingsWelcome(content, guild);
      else if (state.serverSettingsTab === 'webhooks') renderServerSettingsWebhooks(content, guild);
      else if (state.serverSettingsTab === 'events') renderServerSettingsEvents(content, guild);
      else if (state.serverSettingsTab === 'automod') renderServerSettingsAutomod(content, guild);
      else if (state.serverSettingsTab === 'members') renderServerSettingsMembers(content, guild);
      else if (state.serverSettingsTab === 'bans') renderServerSettingsBans(content, guild);
      else if (state.serverSettingsTab === 'audit') renderServerSettingsAudit(content, guild);
      else if (state.serverSettingsTab === 'invites') renderServerSettingsInvites(content, guild);
      else if (state.serverSettingsTab === 'danger') renderServerSettingsDanger(content, guild);
      else renderServerSettingsOverview(content, guild);
    }

    function serverIconNode(guild, className) {
      var icon = el('span', className, initialOf(guild.name || '#'));
      icon.style.background = safeColor(guild.iconColor);
      if (guild.iconUrl) {
        var image = el('img');
        image.alt = '';
        image.addEventListener('load', function () {
          icon.classList.add('has-image');
        });
        image.addEventListener('error', function () {
          icon.classList.remove('has-image');
          image.remove();
        });
        image.src = safeUrl(guild.iconUrl);
        icon.appendChild(image);
      }
      return icon;
    }

    async function prepareServerPicture(file, kind) {
      if (file.size > 10 * 1024 * 1024) throw new Error('That picture is larger than 10 MB. Pick a smaller one.');
      if (file.type === 'image/gif') return file;
      if (['image/png', 'image/jpeg', 'image/webp'].indexOf(file.type) === -1) {
        throw new Error('Use a PNG, JPEG, GIF or WebP picture.');
      }
      var bitmap = await createImageBitmap(file);
      try {
        if (bitmap.width > 12000 || bitmap.height > 12000) throw new Error('That picture is too tall or too wide.');
        var width = kind === 'icon' ? 512 : 1280;
        var height = kind === 'icon' ? 512 : 480;
        var scale = Math.max(width / bitmap.width, height / bitmap.height);
        var drawWidth = Math.round(bitmap.width * scale);
        var drawHeight = Math.round(bitmap.height * scale);
        var canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        var context = canvas.getContext('2d');
        if (!context) throw new Error('This browser cannot resize the picture.');
        context.imageSmoothingQuality = 'high';
        context.drawImage(bitmap, Math.round((width - drawWidth) / 2), Math.round((height - drawHeight) / 2), drawWidth, drawHeight);
        var qualities = [0.9, 0.8, 0.7, 0.6, 0.5];
        for (var i = 0; i < qualities.length; i += 1) {
          var blob = await new Promise(function (resolve) {
            canvas.toBlob(resolve, 'image/webp', qualities[i]);
          });
          if (blob && blob.size <= 2 * 1024 * 1024) return blob;
        }
        throw new Error('That picture is still too large after resizing.');
      } finally {
        bitmap.close();
      }
    }

    function serverSettingsPicture(section, guild, kind, canEdit) {
      var isIcon = kind === 'icon';
      var label = isIcon ? 'Server icon' : 'Server banner';
      var url = isIcon ? guild.iconUrl : guild.bannerUrl;
      var card = el('div', 'server-settings-picture');
      var preview;
      if (isIcon) {
        preview = serverIconNode(guild, 'server-settings-picture-icon');
      } else {
        preview = el('div', 'server-settings-picture-banner');
        preview.style.background = safeColor(guild.iconColor);
        if (url) {
          var img = el('img');
          img.alt = '';
          img.addEventListener('error', function () { img.remove(); });
          img.src = safeUrl(url);
          preview.appendChild(img);
        }
      }
      card.appendChild(preview);
      var info = el('div', 'server-settings-picture-info');
      info.appendChild(el('div', 'server-settings-card-title', label));
      info.appendChild(el('div', 'server-settings-card-meta', 'Up to 10 MB. PNG, JPEG, GIF or WebP.'));
      var actions = el('div', 'server-settings-picture-actions');
      var picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = 'image/png,image/jpeg,image/webp,image/gif';
      picker.hidden = true;
      picker.setAttribute('data-server-picture-file', kind);
      var upload = el('button', 'button small', url ? 'Change' : 'Upload');
      upload.type = 'button';
      upload.disabled = !canEdit || state.serverSettingsBusy;
      upload.setAttribute('aria-label', (url ? 'Change ' : 'Upload ') + label.toLowerCase());
      upload.setAttribute('data-server-picture-upload', kind);
      upload.addEventListener('click', function () { picker.click(); });
      actions.appendChild(upload);
      if (url) {
        var clear = el('button', 'button ghost small', 'Remove');
        clear.type = 'button';
        clear.disabled = !canEdit || state.serverSettingsBusy;
        clear.setAttribute('aria-label', 'Remove ' + label.toLowerCase());
        clear.setAttribute('data-server-picture-remove', kind);
        clear.addEventListener('click', function () { savePicture(null); });
        actions.appendChild(clear);
      }
      info.appendChild(actions);
      info.appendChild(picker);
      card.appendChild(info);
      section.appendChild(card);

      async function savePicture(file) {
        if (!canEdit || state.serverSettingsBusy) return;
        state.serverSettingsBusy = true;
        upload.disabled = true;
        if (clear) clear.disabled = true;
        showServerSettingsAlert('notice', file ? 'Uploading ' + label.toLowerCase() + '…' : 'Removing ' + label.toLowerCase() + '…');
        var message = '';
        var errorMessage = '';
        try {
          var media = file ? await uploadServerMedia(await prepareServerPicture(file, kind), kind) : null;
          var body = {};
          body[isIcon ? 'iconMediaId' : 'bannerMediaId'] = media ? media.id : null;
          var result = await api('/api/guilds/' + encodeURIComponent(guild.id), { method: 'PATCH', body: body });
          if (result && result.guild && state.guilds.indexOf(guild) !== -1) adoptGuild(result.guild);
          message = label + (file ? ' updated.' : ' removed.');
        } catch (error) {
          errorMessage = error.message || 'Could not update ' + label.toLowerCase() + '.';
        } finally {
          state.serverSettingsBusy = false;
          picker.value = '';
          var current = activeGuild();
          var draft = serverSettingsModalOpen() ? captureServerSettingsDraft() : null;
          renderAll();
          if (serverSettingsModalOpen()) {
            renderServerSettings();
            restoreServerSettingsDraft(draft);
            if (current && current.id === guild.id && state.serverSettingsTab === 'overview') {
              showServerSettingsAlert(errorMessage ? 'error' : 'notice', errorMessage || message);
            }
          }
        }
      }
      picker.addEventListener('change', function () {
        if (picker.files && picker.files[0]) savePicture(picker.files[0]);
      });
    }

    function rerenderServerSettingsPreservingDraft() {
      var draft = serverSettingsModalOpen() ? captureServerSettingsDraft() : null;
      renderServerSettings();
      if (draft) restoreServerSettingsDraft(draft);
    }

    async function loadServerRetention() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      var request = ++state.serverRetentionRequest;
      state.serverRetentionError = '';
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/retention');
        if (state.serverRetentionRequest !== request) return;
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverRetentionDays = Number((data && data.retentionDays) || 0);
      } catch (error) {
        if (state.serverRetentionRequest !== request) return;
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverRetentionDays = null;
        state.serverRetentionError = error.message || 'Could not load message retention.';
      }
      if (state.serverRetentionRequest !== request) return;
      if (serverSettingsModalOpen() && state.serverSettingsTab === 'overview') {
        var modal = $('[data-server-settings-modal]');
        var card = modal ? $('[data-server-retention-card]', modal) : null;
        var current = activeGuild();
        if (current && card) {
          card.replaceWith(serverRetentionCard(memberHasPermission(current, 'manageGuild')));
        } else {
          rerenderServerSettingsPreservingDraft();
        }
      }
    }

    function serverRetentionCard(canEdit) {
      var card = el('div', 'server-settings-card server-settings-retention');
      card.setAttribute('data-server-retention-card', '');
      card.appendChild(el('div', 'server-settings-card-title', 'Old messages'));
      card.appendChild(
        el(
          'div',
          'server-settings-card-meta',
          'Messages older than this are deleted. Files stay, text goes.',
        ),
      );
      if (state.serverRetentionError) {
        card.appendChild(
          el(
            'div',
            'server-settings-card-meta server-settings-retention-error',
            state.serverRetentionError,
          ),
        );
      } else if (state.serverRetentionDays === null) {
        card.appendChild(el('div', 'server-settings-card-meta', 'Loading retention…'));
      }
      var options = el('div', 'server-settings-retention-options');
      [
        { value: 0, label: 'Keep for ever' },
        { value: 30, label: '30 days' },
        { value: 90, label: '90 days' },
        { value: 365, label: 'One year' },
      ].forEach(function (option) {
        var selected = state.serverRetentionDays === option.value;
        var button = el('button', 'button small' + (selected ? '' : ' ghost'), option.label);
        button.type = 'button';
        button.setAttribute('data-server-retention', String(option.value));
        button.setAttribute('aria-pressed', selected ? 'true' : 'false');
        button.disabled =
          !canEdit || state.serverRetentionBusy || state.serverRetentionDays === null;
        button.addEventListener('click', function () {
          setServerRetention(option.value);
        });
        options.appendChild(button);
      });
      card.appendChild(options);
      return card;
    }

    async function setServerRetention(days) {
      var guild = activeGuild();
      if (
        !guild ||
        !memberHasPermission(guild, 'manageGuild') ||
        state.serverRetentionBusy ||
        state.serverRetentionDays === days
      ) {
        return;
      }
      var guildId = guild.id;
      var request = ++state.serverRetentionRequest;
      state.serverRetentionBusy = true;
      rerenderServerSettingsPreservingDraft();
      try {
        await api('/api/guilds/' + encodeURIComponent(guildId) + '/retention', {
          method: 'PATCH',
          body: { days: days },
        });
        if (state.serverRetentionRequest !== request) return;
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverRetentionDays = days;
        state.serverRetentionError = '';
        showServerSettingsAlert(
          'notice',
          days === 0 ? 'Messages are kept for ever.' : 'Old messages go after ' + days + ' days.',
        );
      } catch (error) {
        if (state.serverRetentionRequest !== request) return;
        showServerSettingsAlert('error', error.message || 'Could not save message retention.');
      } finally {
        if (state.serverRetentionRequest === request) {
          state.serverRetentionBusy = false;
          if (serverSettingsModalOpen() && state.serverSettingsTab === 'overview') {
            rerenderServerSettingsPreservingDraft();
          }
        }
      }
    }

    function renderServerSettingsOverview(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'overview');
      var canManageGuild = memberHasPermission(guild, 'manageGuild');
      var retentionCard = serverRetentionCard(canManageGuild);
      var preview = el('div', 'server-settings-guild-preview');
      var banner = el('div', 'server-settings-guild-banner');
      banner.style.background = safeColor(guild.iconColor);
      if (guild.bannerUrl) {
        var bannerImage = el('img');
        bannerImage.alt = '';
        bannerImage.addEventListener('error', function () { bannerImage.remove(); });
        bannerImage.src = safeUrl(guild.bannerUrl);
        banner.appendChild(bannerImage);
      }
      preview.appendChild(banner);
      var previewDetails = el('div', 'server-settings-guild-details');
      previewDetails.appendChild(serverIconNode(guild, 'server-settings-picture-icon'));
      var previewInfo = el('div', 'server-settings-picture-info');
      previewInfo.appendChild(el('div', 'server-settings-card-title', guild.name || 'Server'));
      previewInfo.appendChild(el('div', 'server-settings-card-meta', (guild.members || []).length + ' members · ' + (guild.channels || []).length + ' channels'));
      previewDetails.appendChild(previewInfo);
      preview.appendChild(previewDetails);
      section.appendChild(preview);
      section.appendChild(
        el(
          'p',
          'server-settings-note',
          canManageGuild
            ? 'Change the server icon, banner, name, icon color and welcome message. Changes appear for every member.'
            : 'Only staff with Manage server can change these settings.',
        ),
      );
      serverSettingsPicture(section, guild, 'icon', canManageGuild);
      serverSettingsPicture(section, guild, 'server-banner', canManageGuild);
      if (!canManageGuild) {
        var summary = el('div', 'server-settings-card');
        summary.appendChild(el('div', 'server-settings-card-title', guild.name || 'Server'));
        summary.appendChild(el('div', 'server-settings-card-meta', 'Icon color: ' + (guild.iconColor || '#5865f2')));
        if (guild.welcomeMessage) {
          summary.appendChild(el('div', 'server-settings-card-meta', 'Welcome message: ' + guild.welcomeMessage));
        }
        section.appendChild(summary);
        section.appendChild(retentionCard);
        content.appendChild(section);
        return;
      }
      var form = el('form', 'server-settings-form');
      form.setAttribute('data-server-overview-form', '');
      var nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.name = 'name';
      nameInput.maxLength = 100;
      nameInput.required = true;
      nameInput.value = guild.name || '';
      nameInput.setAttribute('data-server-overview-name', '');
      var colorInput = document.createElement('input');
      colorInput.type = 'text';
      colorInput.name = 'iconColor';
      colorInput.maxLength = 9;
      colorInput.placeholder = '#5865f2';
      colorInput.value = guild.iconColor || '#5865f2';
      colorInput.setAttribute('data-server-overview-color', '');
      var welcomeInput = document.createElement('textarea');
      welcomeInput.name = 'welcomeMessage';
      welcomeInput.rows = 2;
      welcomeInput.maxLength = 200;
      welcomeInput.value = guild.welcomeMessage || '';
      welcomeInput.setAttribute('data-server-overview-welcome', '');
      var row = el('div', 'server-settings-row');
      row.appendChild(serverSettingsField('Server name', nameInput));
      row.appendChild(serverSettingsField('Icon color', colorInput));
      form.appendChild(row);
      form.appendChild(serverSettingsField('Welcome message', welcomeInput));
      var saveButton = el('button', 'button', 'Save overview');
      saveButton.type = 'submit';
      form.appendChild(saveButton);
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (state.serverSettingsBusy) return;
        var colorValue = colorInput.value.trim();
        if (!/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(colorValue)) {
          showServerSettingsAlert('error', 'Use a hex color like #5865f2.');
          return;
        }
        state.serverSettingsBusy = true;
        saveButton.disabled = true;
        try {
          var result = await api('/api/guilds/' + encodeURIComponent(guild.id), {
            method: 'PATCH',
            body: {
              name: nameInput.value,
              iconColor: colorValue,
              welcomeMessage: welcomeInput.value,
            },
          });
          if (result && result.guild && state.guilds.indexOf(guild) !== -1) adoptGuild(result.guild);
          state.serverSettingsBusy = false;
          renderAll();
          renderServerSettings();
          if (activeGuild() === guild && serverSettingsModalOpen() && state.serverSettingsTab === 'overview') {
            showServerSettingsAlert('notice', 'Server settings saved.');
          }
        } catch (error) {
          showServerSettingsAlert('error', error.message || 'Could not save server settings.');
        } finally {
          state.serverSettingsBusy = false;
          saveButton.disabled = false;
        }
      });
      section.appendChild(form);
      section.appendChild(retentionCard);
      content.appendChild(section);
    }

    async function loadServerSettingsRoles() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsRoles = null;
      state.serverSettingsRolesError = '';
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/roles');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        var roles = Array.isArray(data.roles) ? data.roles : [];
        state.serverSettingsRoles = roles;
        current.roles = roles;
        var validRoleIds = {};
        serverSettingsCustomRoles(roles).forEach(function (role) {
          validRoleIds[role.id] = true;
        });
        (current.members || []).forEach(function (member) {
          if (!member || !Array.isArray(member.roleIds)) return;
          member.roleIds = member.roleIds.filter(function (roleId) {
            return Boolean(validRoleIds[roleId]);
          });
          state.membersById[member.id] = member;
        });
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsRoles = [];
        state.serverSettingsRolesError = error.message || 'Could not load roles.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    async function loadServerSettingsBans() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsBans = null;
      state.serverSettingsBansError = '';
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/bans');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsBans = Array.isArray(data.bans) ? data.bans : [];
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsBans = [];
        state.serverSettingsBansError = error.message || 'Could not load bans.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    async function loadServerSettingsAudit() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsAudit = null;
      state.serverSettingsAuditError = '';
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/audit');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsAudit = Array.isArray(data.entries) ? data.entries : [];
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsAudit = [];
        state.serverSettingsAuditError = error.message || 'Could not load the audit log.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    function appendServerSettingsLoadState(section, error, value, loadingText) {
      if (error) {
        section.appendChild(el('div', 'server-settings-empty error', error));
        return true;
      }
      if (value === null) {
        section.appendChild(el('div', 'server-settings-loading', loadingText));
        return true;
      }
      return false;
    }

    async function uploadServerMedia(file, kind) {
      var response;
      try {
        response = await fetch('/api/media?kind=' + encodeURIComponent(kind), {
          method: 'POST',
          headers: { 'Content-Type': file.type || 'application/octet-stream' },
          body: file,
          credentials: 'same-origin',
        });
      } catch (error) {
        throw new Error('Could not reach the server.');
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
      if (!response.ok || !data || !data.media || !data.media.id) {
        var failure = new Error((data && (data.error || data.message)) || 'Upload failed (' + response.status + ').');
        failure.status = response.status;
        throw failure;
      }
      return data.media;
    }

    function copyTextValue(value, successMessage) {
      function copied() {
        pushToast(successMessage || 'Copied.', 'success');
      }
      function fallback() {
        var area = document.createElement('textarea');
        area.value = value;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        var ok = false;
        try {
          ok = document.execCommand('copy');
        } catch (error) {
          ok = false;
        }
        document.body.removeChild(area);
        if (ok) copied();
        else pushToast('Could not copy. Select the text and copy it.', 'error');
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(copied, fallback);
      } else {
        fallback();
      }
    }

    function datetimeLocalValue(ms) {
      var date = new Date(Number(ms) || Date.now());
      function pad(value) {
        return value < 10 ? '0' + value : String(value);
      }
      return (
        date.getFullYear() +
        '-' +
        pad(date.getMonth() + 1) +
        '-' +
        pad(date.getDate()) +
        'T' +
        pad(date.getHours()) +
        ':' +
        pad(date.getMinutes())
      );
    }

    function defaultEventTimes() {
      var start = new Date();
      start.setMinutes(0, 0, 0);
      start.setHours(start.getHours() + 1);
      var end = new Date(start.getTime() + 3600000);
      return { start: start.getTime(), end: end.getTime() };
    }

    async function loadServerSettingsEmojis() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsEmojis = null;
      state.serverSettingsEmojisError = '';
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/emojis');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsEmojis = Array.isArray(data.emojis) ? data.emojis : [];
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsEmojis = [];
        state.serverSettingsEmojisError = error.message || 'Could not load emoji.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    async function loadServerSettingsStickers() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsStickers = null;
      state.serverSettingsStickersError = '';
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/stickers');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsStickers = Array.isArray(data.stickers) ? data.stickers : [];
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsStickers = [];
        state.serverSettingsStickersError = error.message || 'Could not load stickers.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    async function loadServerSettingsSounds() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsSounds = null;
      state.serverSettingsSoundsError = '';
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/sounds');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsSounds = Array.isArray(data.sounds) ? data.sounds : [];
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsSounds = [];
        state.serverSettingsSoundsError = error.message || 'Could not load sounds.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    function renderServerSettingsEmojis(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'emoji');
      content.appendChild(section);
      var canEdit = memberIsServerAdmin(guild);
      section.appendChild(
        el(
          'p',
          'server-settings-note',
          'Type a name between two colons in a message, like :party_parrot:. A server can hold 50 custom emoji.',
        ),
      );
      if (appendServerSettingsLoadState(section, state.serverSettingsEmojisError, state.serverSettingsEmojis, 'Loading emoji…')) return;
      var rows = state.serverSettingsEmojis || [];
      async function moveEmoji(index, delta) {
        var target = index + delta;
        if (state.serverSettingsBusy || target < 0 || target >= rows.length) return;
        var next = rows.slice();
        var moved = next.splice(index, 1)[0];
        next.splice(target, 0, moved);
        state.serverSettingsBusy = true;
        try {
          await api('/api/guilds/' + encodeURIComponent(guild.id) + '/emojis/order', {
            method: 'PUT',
            body: {
              ids: next.map(function (item) {
                return item.id;
              }),
            },
          });
          await refreshGuildFromServer(guild.id);
          showServerSettingsAlert('notice', 'Emoji order saved.');
        } catch (error) {
          showServerSettingsAlert('error', error.message || 'Could not move that emoji.');
        } finally {
          state.serverSettingsBusy = false;
        }
      }
      if (canEdit) {
        var form = el('form', 'server-settings-form');
        form.setAttribute('data-emoji-form', '');
        var row = el('div', 'server-settings-row');
        var nameInput = document.createElement('input');
        nameInput.setAttribute('data-emoji-name', '');
        nameInput.placeholder = 'party_parrot';
        nameInput.maxLength = 24;
        var fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
        fileInput.setAttribute('data-emoji-file', '');
        row.appendChild(serverSettingsField('Emoji name', nameInput));
        row.appendChild(serverSettingsField('Picture', fileInput));
        form.appendChild(row);
        var addButton = el('button', 'button small', 'Add emoji');
        addButton.type = 'submit';
        addButton.setAttribute('data-emoji-add', '');
        form.appendChild(addButton);
        form.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (state.serverSettingsBusy) return;
          var name = nameInput.value.trim().toLowerCase();
          if (!/^[a-z0-9_]{2,24}$/.test(name)) {
            showServerSettingsAlert('error', 'Use 2 to 24 letters, numbers or underscores, like party_parrot.');
            return;
          }
          var file = fileInput.files && fileInput.files[0];
          if (!file) {
            showServerSettingsAlert('error', 'Pick a picture first.');
            return;
          }
          state.serverSettingsBusy = true;
          addButton.disabled = true;
          try {
            var media = await uploadServerMedia(file, 'emoji');
            await api('/api/guilds/' + encodeURIComponent(guild.id) + '/emojis', {
              method: 'POST',
              body: { name: name, mediaId: media.id },
            });
            await refreshGuildFromServer(guild.id);
            showServerSettingsAlert('notice', ':' + name + ': is ready.');
          } catch (error) {
            showServerSettingsAlert('error', error.message || 'Could not add that emoji.');
          } finally {
            state.serverSettingsBusy = false;
            addButton.disabled = false;
          }
        });
        section.appendChild(form);
      }
      if (!rows.length) {
        section.appendChild(el('div', 'server-settings-empty', canEdit ? 'No emoji yet. Add one above.' : 'No emoji yet.'));
        return;
      }
      var grid = el('div', 'server-settings-asset-grid');
      rows.forEach(function (emoji, index) {
        var card = el('div', 'server-settings-asset server-settings-emoji');
        card.setAttribute('data-emoji-id', emoji.id || '');
        var image = document.createElement('img');
        image.src = safeUrl(emoji.url);
        image.alt = '';
        image.loading = 'lazy';
        card.appendChild(image);
        card.appendChild(el('div', 'server-settings-asset-name', ':' + (emoji.name || '') + ':'));
        card.appendChild(
          el(
            'div',
            'server-settings-card-meta',
            emoji.uses ? 'Sent ' + emoji.uses + ' time' + (emoji.uses === 1 ? '' : 's') : 'Not sent yet',
          ),
        );
        if (canEdit) {
          var renameForm = el('form', 'server-settings-inline-form');
          renameForm.hidden = true;
          var renameInput = document.createElement('input');
          renameInput.setAttribute('data-emoji-rename-input', '');
          renameInput.setAttribute('aria-label', 'New emoji name');
          renameInput.maxLength = 24;
          var renameSave = el('button', 'button small', 'Save');
          renameSave.type = 'submit';
          renameSave.setAttribute('data-emoji-rename-save', '');
          var renameCancel = el('button', 'button ghost small', 'Cancel');
          renameCancel.type = 'button';
          renameCancel.setAttribute('data-emoji-rename-cancel', '');
          renameForm.appendChild(renameInput);
          renameForm.appendChild(renameSave);
          renameForm.appendChild(renameCancel);
          renameForm.addEventListener('submit', async function (event) {
            event.preventDefault();
            if (state.serverSettingsBusy) return;
            var clean = renameInput.value.trim().toLowerCase();
            if (!/^[a-z0-9_]{2,24}$/.test(clean)) {
              showServerSettingsAlert('error', 'Use 2 to 24 letters, numbers or underscores.');
              return;
            }
            if (clean === emoji.name) {
              renameForm.hidden = true;
              return;
            }
            state.serverSettingsBusy = true;
            renameSave.disabled = true;
            try {
              await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/emojis/' + encodeURIComponent(emoji.id),
                { method: 'PATCH', body: { name: clean } },
              );
              await refreshGuildFromServer(guild.id);
              showServerSettingsAlert('notice', ':' + emoji.name + ': is now :' + clean + ':');
            } catch (error) {
              renameSave.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not rename that emoji.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          renameCancel.addEventListener('click', function () {
            renameForm.hidden = true;
          });
          card.appendChild(renameForm);
          var controls = el('div', 'server-settings-member-controls');
          var up = el('button', 'button ghost small', 'Up');
          up.type = 'button';
          up.disabled = index === 0;
          up.setAttribute('data-emoji-up', emoji.id || '');
          up.setAttribute('aria-label', 'Move :' + emoji.name + ': up');
          up.addEventListener('click', function () {
            moveEmoji(index, -1);
          });
          var down = el('button', 'button ghost small', 'Down');
          down.type = 'button';
          down.disabled = index === rows.length - 1;
          down.setAttribute('data-emoji-down', emoji.id || '');
          down.setAttribute('aria-label', 'Move :' + emoji.name + ': down');
          down.addEventListener('click', function () {
            moveEmoji(index, 1);
          });
          var rename = el('button', 'button ghost small', 'Rename');
          rename.type = 'button';
          rename.setAttribute('data-emoji-rename', emoji.id || '');
          rename.setAttribute('aria-label', 'Rename :' + emoji.name + ':');
          rename.addEventListener('click', function () {
            renameForm.hidden = false;
            renameInput.value = emoji.name || '';
            renameInput.focus();
          });
          var del = el('button', 'button ghost small', 'Delete');
          del.type = 'button';
          del.setAttribute('data-emoji-delete', emoji.id || '');
          del.setAttribute('aria-label', 'Delete :' + emoji.name + ':');
          del.addEventListener('click', async function () {
            if (state.serverSettingsBusy) return;
            if (!window.confirm('Delete :' + emoji.name + ':? Messages that already use it keep the text.')) return;
            state.serverSettingsBusy = true;
            del.disabled = true;
            try {
              await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/emojis/' + encodeURIComponent(emoji.id),
                { method: 'DELETE' },
              );
              await refreshGuildFromServer(guild.id);
              showServerSettingsAlert('notice', ':' + emoji.name + ': was deleted.');
            } catch (error) {
              del.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not delete that emoji.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          controls.appendChild(up);
          controls.appendChild(down);
          controls.appendChild(rename);
          controls.appendChild(del);
          card.appendChild(controls);
        }
        grid.appendChild(card);
      });
      section.appendChild(grid);
    }

    function renderServerSettingsStickers(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'stickers');
      content.appendChild(section);
      var canEdit = memberIsServerAdmin(guild);
      section.appendChild(
        el(
          'p',
          'server-settings-note',
          'Stickers send as a large picture on their own. PNG, JPEG, WebP and GIF work, up to 512 by 512 pixels and 1 MB each.',
        ),
      );
      if (appendServerSettingsLoadState(section, state.serverSettingsStickersError, state.serverSettingsStickers, 'Loading stickers…')) return;
      var rows = state.serverSettingsStickers || [];
      if (canEdit) {
        var form = el('form', 'server-settings-form');
        form.setAttribute('data-sticker-form', '');
        var row = el('div', 'server-settings-row');
        var nameInput = document.createElement('input');
        nameInput.setAttribute('data-sticker-name', '');
        nameInput.placeholder = 'game_night';
        nameInput.maxLength = 24;
        var descInput = document.createElement('input');
        descInput.setAttribute('data-sticker-description', '');
        descInput.placeholder = 'For Friday nights';
        descInput.maxLength = 100;
        row.appendChild(serverSettingsField('Name', nameInput));
        row.appendChild(serverSettingsField('Description', descInput));
        form.appendChild(row);
        var fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
        fileInput.setAttribute('data-sticker-file', '');
        form.appendChild(serverSettingsField('Picture', fileInput));
        var addButton = el('button', 'button small', 'Add sticker');
        addButton.type = 'submit';
        addButton.setAttribute('data-sticker-add', '');
        form.appendChild(addButton);
        form.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (state.serverSettingsBusy) return;
          var name = nameInput.value.trim().toLowerCase();
          if (!/^[a-z0-9_]{2,24}$/.test(name)) {
            showServerSettingsAlert('error', 'Use 2 to 24 letters, numbers or underscores, like game_night.');
            return;
          }
          var file = fileInput.files && fileInput.files[0];
          if (!file) {
            showServerSettingsAlert('error', 'Pick a sticker picture first.');
            return;
          }
          if (file.size > 1024 * 1024) {
            showServerSettingsAlert('error', 'Keep a sticker under 1 MB.');
            return;
          }
          state.serverSettingsBusy = true;
          addButton.disabled = true;
          try {
            var media = await uploadServerMedia(file, 'sticker');
            await api('/api/guilds/' + encodeURIComponent(guild.id) + '/stickers', {
              method: 'POST',
              body: { name: name, description: descInput.value.trim(), mediaId: media.id },
            });
            await refreshGuildFromServer(guild.id);
            showServerSettingsAlert('notice', 'Sticker ' + name + ' is ready.');
          } catch (error) {
            showServerSettingsAlert('error', error.message || 'Could not add that sticker.');
          } finally {
            state.serverSettingsBusy = false;
            addButton.disabled = false;
          }
        });
        section.appendChild(form);
      }
      if (!rows.length) {
        section.appendChild(el('div', 'server-settings-empty', canEdit ? 'No stickers yet. Add one above.' : 'No stickers yet.'));
        return;
      }
      var grid = el('div', 'server-settings-asset-grid');
      rows.forEach(function (sticker) {
        var card = el('div', 'server-settings-asset server-settings-sticker');
        card.setAttribute('data-sticker-id', sticker.id || '');
        var image = document.createElement('img');
        image.src = safeUrl(sticker.url);
        image.alt = '';
        image.loading = 'lazy';
        card.appendChild(image);
        card.appendChild(el('div', 'server-settings-asset-name', sticker.name || 'Sticker'));
        if (sticker.description) {
          card.appendChild(el('div', 'server-settings-card-meta', sticker.description));
        }
        card.appendChild(
          el(
            'div',
            'server-settings-card-meta',
            sticker.uses ? 'Sent ' + sticker.uses + ' time' + (sticker.uses === 1 ? '' : 's') : 'Not sent yet',
          ),
        );
        if (canEdit) {
          var del = el('button', 'button ghost small', 'Delete');
          del.type = 'button';
          del.setAttribute('data-sticker-delete', sticker.id || '');
          del.setAttribute('aria-label', 'Delete ' + sticker.name);
          del.addEventListener('click', async function () {
            if (state.serverSettingsBusy) return;
            if (!window.confirm('Delete the sticker ' + sticker.name + '? Messages that already sent it keep the picture.')) return;
            state.serverSettingsBusy = true;
            del.disabled = true;
            try {
              await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/stickers/' + encodeURIComponent(sticker.id),
                { method: 'DELETE' },
              );
              await refreshGuildFromServer(guild.id);
              showServerSettingsAlert('notice', 'Sticker ' + sticker.name + ' was deleted.');
            } catch (error) {
              del.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not delete that sticker.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          card.appendChild(del);
        }
        grid.appendChild(card);
      });
      section.appendChild(grid);
    }

    function renderServerSettingsSounds(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'soundboard');
      content.appendChild(section);
      var canEdit = memberIsServerAdmin(guild);
      section.appendChild(
        el(
          'p',
          'server-settings-note',
          'Short clips anyone in a voice room can play. Each clip must be 10 seconds or less and under 1 MB. MP3, OGG, WAV, M4A, WebM and FLAC work.',
        ),
      );
      if (appendServerSettingsLoadState(section, state.serverSettingsSoundsError, state.serverSettingsSounds, 'Loading sounds…')) return;
      var rows = state.serverSettingsSounds || [];
      if (canEdit) {
        var form = el('form', 'server-settings-form');
        form.setAttribute('data-sound-form', '');
        var nameInput = document.createElement('input');
        nameInput.setAttribute('data-sound-name', '');
        nameInput.placeholder = 'air horn';
        nameInput.maxLength = 31;
        form.appendChild(serverSettingsField('Sound name', nameInput));
        var fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = 'audio/mpeg,audio/ogg,audio/wav,audio/mp4,audio/webm,audio/flac,.mp3,.ogg,.wav,.m4a,.webm,.flac';
        fileInput.setAttribute('data-sound-file', '');
        form.appendChild(serverSettingsField('Sound file', fileInput));
        var addButton = el('button', 'button small', 'Add sound');
        addButton.type = 'submit';
        addButton.setAttribute('data-sound-add', '');
        form.appendChild(addButton);
        form.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (state.serverSettingsBusy) return;
          var name = nameInput.value.trim().toLowerCase().replace(/\s+/g, ' ');
          if (!/^[a-z0-9][a-z0-9 _-]{1,30}$/.test(name)) {
            showServerSettingsAlert('error', 'Use 2 to 31 letters, numbers, spaces, dashes or underscores.');
            return;
          }
          var file = fileInput.files && fileInput.files[0];
          if (!file) {
            showServerSettingsAlert('error', 'Pick a sound file first.');
            return;
          }
          if (file.size > 1024 * 1024) {
            showServerSettingsAlert('error', 'Keep a sound under 1 MB.');
            return;
          }
          state.serverSettingsBusy = true;
          addButton.disabled = true;
          try {
            var media = await uploadServerMedia(file, 'sound');
            await api('/api/guilds/' + encodeURIComponent(guild.id) + '/sounds', {
              method: 'POST',
              body: { name: name, mediaId: media.id },
            });
            await refreshGuildFromServer(guild.id);
            showServerSettingsAlert('notice', 'Sound ' + name + ' is ready.');
          } catch (error) {
            showServerSettingsAlert('error', error.message || 'Could not add that sound.');
          } finally {
            state.serverSettingsBusy = false;
            addButton.disabled = false;
          }
        });
        section.appendChild(form);
      }
      if (!rows.length) {
        section.appendChild(el('div', 'server-settings-empty', canEdit ? 'No sounds yet. Add one above.' : 'No sounds yet.'));
        return;
      }
      var list = el('div', 'server-settings-list');
      rows.forEach(function (sound) {
        var row = el('div', 'server-settings-asset server-settings-sound');
        row.setAttribute('data-sound-id', sound.id || '');
        var icon = el('div', 'server-settings-asset-sound-icon', '♪');
        row.appendChild(icon);
        row.appendChild(el('div', 'server-settings-asset-name', sound.name || 'Sound'));
        row.appendChild(
          el(
            'div',
            'server-settings-card-meta',
            sound.uses ? 'Played ' + sound.uses + ' time' + (sound.uses === 1 ? '' : 's') : 'Not played yet',
          ),
        );
        var controls = el('div', 'server-settings-member-controls');
        var play = el('button', 'button ghost small', 'Play');
        play.type = 'button';
        play.setAttribute('data-sound-play', sound.id || '');
        play.setAttribute('aria-label', 'Play ' + sound.name);
        play.addEventListener('click', function () {
          try {
            if (typeof Audio !== 'undefined') {
              var audio = new Audio(safeUrl(sound.url));
              var started = audio.play();
              if (started && typeof started.catch === 'function') started.catch(function () {});
            }
          } catch (error) {
            /* playback is optional in this environment */
          }
        });
        controls.appendChild(play);
        if (canEdit) {
          var del = el('button', 'button ghost small', 'Delete');
          del.type = 'button';
          del.setAttribute('data-sound-delete', sound.id || '');
          del.setAttribute('aria-label', 'Delete ' + sound.name);
          del.addEventListener('click', async function () {
            if (state.serverSettingsBusy) return;
            if (!window.confirm('Delete the sound ' + sound.name + '?')) return;
            state.serverSettingsBusy = true;
            del.disabled = true;
            try {
              await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/sounds/' + encodeURIComponent(sound.id),
                { method: 'DELETE' },
              );
              await refreshGuildFromServer(guild.id);
              showServerSettingsAlert('notice', 'Sound ' + sound.name + ' was deleted.');
            } catch (error) {
              del.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not delete that sound.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          controls.appendChild(del);
        }
        row.appendChild(controls);
        list.appendChild(row);
      });
      section.appendChild(list);
    }

    async function loadServerSettingsAutomod() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsAutomod = null;
      state.serverSettingsAutomodError = '';
      if (!memberIsServerAdmin(guild)) {
        state.serverSettingsAutomod = [];
        if (serverSettingsModalOpen()) renderServerSettings();
        return;
      }
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/automod');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsAutomod = Array.isArray(data.rules) ? data.rules : [];
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsAutomod = [];
        state.serverSettingsAutomodError = error.message || 'Could not load AutoMod rules.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    function automodRuleSummary(rule) {
      if (rule.kind === 'keyword') {
        var words = Array.isArray(rule.words) ? rule.words : [];
        var list = words.slice(0, 3).join(', ');
        return words.length + ' ' + (words.length === 1 ? 'phrase' : 'phrases') + ': ' + list + (words.length > 3 ? '…' : '');
      }
      if (rule.kind === 'mentions') return (rule.threshold || 5) + ' or more mentions in one message';
      if (rule.kind === 'invite') return 'Server invite links';
      return 'Any web link';
    }

    function renderServerSettingsAutomod(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'automod');
      content.appendChild(section);
      var head = el('div', 'server-settings-card-row');
      var intro = el('div', '');
      intro.appendChild(el('h3', 'server-settings-heading', 'AutoMod'));
      intro.appendChild(
        el(
          'p',
          'server-settings-note',
          'Rules run before a message is saved in a text channel or forum. Owners, admins, moderators with Manage messages, and bots are exempt. Every block and timeout is written to the audit log.',
        ),
      );
      head.appendChild(intro);
      var refresh = el('button', 'button ghost small', 'Refresh');
      refresh.type = 'button';
      refresh.setAttribute('data-automod-refresh', '');
      refresh.addEventListener('click', function () {
        loadServerSettingsAutomod();
      });
      head.appendChild(refresh);
      section.appendChild(head);
      if (!memberIsServerAdmin(guild)) {
        section.appendChild(el('div', 'server-settings-empty', 'Only the owner and admins can manage AutoMod.'));
        return;
      }
      if (state.serverSettingsAutomodError) {
        var errBox = el('div', 'server-settings-empty error', state.serverSettingsAutomodError);
        errBox.setAttribute('role', 'alert');
        errBox.setAttribute('data-automod-error', '');
        section.appendChild(errBox);
      }
      if (state.serverSettingsAutomod === null) {
        section.appendChild(el('div', 'server-settings-loading', 'Loading AutoMod rules…'));
        return;
      }
      var form = el('form', 'server-settings-form server-settings-automod-form');
      form.setAttribute('data-automod-form', '');
      form.appendChild(el('h3', 'server-settings-heading', 'Add a rule'));
      var topRow = el('div', 'server-settings-row');
      var nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.maxLength = 60;
      nameInput.required = true;
      nameInput.placeholder = 'Block spoilers';
      nameInput.setAttribute('data-automod-name', '');
      topRow.appendChild(serverSettingsField('Rule name', nameInput));
      var kindSelect = document.createElement('select');
      kindSelect.setAttribute('data-automod-kind', '');
      AUTOMOD_KINDS.forEach(function (entry) {
        var option = document.createElement('option');
        option.value = entry.value;
        option.textContent = entry.label;
        kindSelect.appendChild(option);
      });
      topRow.appendChild(serverSettingsField('Rule type', kindSelect));
      form.appendChild(topRow);
      var keywordField = document.createElement('div');
      keywordField.setAttribute('data-automod-keyword-field', '');
      var wordsInput = document.createElement('textarea');
      wordsInput.rows = 3;
      wordsInput.maxLength = 1200;
      wordsInput.placeholder = 'spoiler\nleaked ending';
      wordsInput.setAttribute('data-automod-words', '');
      keywordField.appendChild(serverSettingsField('Words or phrases (one per line or comma separated, up to 30)', wordsInput));
      form.appendChild(keywordField);
      var mentionsField = document.createElement('div');
      mentionsField.setAttribute('data-automod-mentions-field', '');
      mentionsField.hidden = true;
      var thresholdInput = document.createElement('input');
      thresholdInput.type = 'number';
      thresholdInput.min = '2';
      thresholdInput.max = '25';
      thresholdInput.value = '5';
      thresholdInput.setAttribute('data-automod-threshold', '');
      mentionsField.appendChild(serverSettingsField('Mention count', thresholdInput));
      form.appendChild(mentionsField);
      var actionRow = el('div', 'server-settings-row');
      var actionSelect = document.createElement('select');
      actionSelect.setAttribute('data-automod-action', '');
      AUTOMOD_ACTIONS.forEach(function (entry) {
        var option = document.createElement('option');
        option.value = entry.value;
        option.textContent = entry.label;
        actionSelect.appendChild(option);
      });
      actionRow.appendChild(serverSettingsField('Action', actionSelect));
      var timeoutField = document.createElement('div');
      timeoutField.setAttribute('data-automod-timeout-field', '');
      timeoutField.hidden = true;
      var timeoutSelect = document.createElement('select');
      timeoutSelect.setAttribute('data-automod-timeout', '');
      AUTOMOD_TIMEOUTS.forEach(function (entry) {
        var option = document.createElement('option');
        option.value = String(entry.minutes);
        option.textContent = entry.label;
        timeoutSelect.appendChild(option);
      });
      timeoutField.appendChild(serverSettingsField('Timeout length', timeoutSelect));
      actionRow.appendChild(timeoutField);
      form.appendChild(actionRow);
      kindSelect.addEventListener('change', function () {
        keywordField.hidden = kindSelect.value !== 'keyword';
        mentionsField.hidden = kindSelect.value !== 'mentions';
      });
      actionSelect.addEventListener('change', function () {
        timeoutField.hidden = actionSelect.value !== 'timeout';
      });
      var formError = el('div', 'auth-alert error');
      formError.setAttribute('role', 'alert');
      formError.setAttribute('data-automod-form-error', '');
      formError.hidden = true;
      form.appendChild(formError);
      var addButton = el('button', 'button small', 'Add rule');
      addButton.type = 'submit';
      addButton.setAttribute('data-automod-create', '');
      form.appendChild(addButton);
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (state.serverSettingsBusy) return;
        formError.hidden = true;
        var name = nameInput.value.trim();
        if (!name) {
          formError.textContent = 'Give the rule a name.';
          formError.hidden = false;
          return;
        }
        var wordList = wordsInput.value
          .split(/[\n,]+/)
          .map(function (entry) {
            return entry.trim();
          })
          .filter(Boolean);
        if (kindSelect.value === 'keyword' && !wordList.length) {
          formError.textContent = 'Add at least one word or phrase.';
          formError.hidden = false;
          return;
        }
        var payload = {
          name: name,
          kind: kindSelect.value,
          action: actionSelect.value,
        };
        if (kindSelect.value === 'keyword') payload.words = wordList;
        if (kindSelect.value === 'mentions') payload.threshold = Number(thresholdInput.value);
        if (actionSelect.value === 'timeout') payload.timeoutMinutes = Number(timeoutSelect.value);
        state.serverSettingsBusy = true;
        addButton.disabled = true;
        try {
          var result = await api('/api/guilds/' + encodeURIComponent(guild.id) + '/automod', {
            method: 'POST',
            body: payload,
          });
          if (!result || !result.rule) throw new Error('Could not add that rule.');
          state.serverSettingsAutomod = (state.serverSettingsAutomod || []).concat([result.rule]);
          state.serverSettingsAutomodError = '';
          renderServerSettings();
          showServerSettingsAlert('notice', 'AutoMod rule added.');
        } catch (error) {
          addButton.disabled = false;
          formError.textContent = error.message || 'Could not add that rule.';
          formError.hidden = false;
        } finally {
          state.serverSettingsBusy = false;
        }
      });
      section.appendChild(form);
      var rules = state.serverSettingsAutomod || [];
      if (!rules.length) {
        section.appendChild(el('div', 'server-settings-empty', 'No AutoMod rules yet. Add a rule above to screen keywords, invites, links or mass mentions.'));
        return;
      }
      var list = el('div', 'server-settings-list');
      rules.forEach(function (rule) {
        var card = el('div', 'server-settings-card server-settings-automod');
        card.setAttribute('data-automod-rule', rule.id || '');
        var info = el('div', 'server-settings-automod-info');
        var line = el('div', 'server-settings-card-head');
        line.appendChild(el('span', 'server-settings-card-title', rule.name || 'Rule'));
        line.appendChild(el('span', 'server-settings-tag', AUTOMOD_KIND_LABELS[rule.kind] || rule.kind || 'Rule'));
        var actionText = AUTOMOD_ACTION_LABELS[rule.action] || rule.action || 'Block';
        if (rule.action === 'timeout' && rule.timeoutMinutes) {
          var timeoutLabel = '';
          AUTOMOD_TIMEOUTS.forEach(function (entry) {
            if (entry.minutes === Number(rule.timeoutMinutes)) timeoutLabel = entry.label;
          });
          actionText += ' · ' + (timeoutLabel || rule.timeoutMinutes + ' min');
        }
        line.appendChild(el('span', 'server-settings-tag ' + (rule.action === 'alert' ? 'warn' : 'danger'), actionText));
        info.appendChild(line);
        info.appendChild(el('div', 'server-settings-card-meta', automodRuleSummary(rule)));
        card.appendChild(info);
        var controls = el('div', 'server-settings-member-controls');
        var toggle = el('button', 'button ghost small', rule.enabled ? 'On' : 'Paused');
        toggle.type = 'button';
        toggle.setAttribute('data-automod-toggle', rule.id || '');
        toggle.setAttribute('aria-pressed', rule.enabled ? 'true' : 'false');
        toggle.addEventListener('click', async function () {
          if (state.serverSettingsBusy) return;
          state.serverSettingsBusy = true;
          toggle.disabled = true;
          try {
            var updated = await api(
              '/api/guilds/' + encodeURIComponent(guild.id) + '/automod/' + encodeURIComponent(rule.id),
              { method: 'PATCH', body: { enabled: !rule.enabled } },
            );
            if (!updated || !updated.rule) throw new Error('Could not change that rule.');
            state.serverSettingsAutomod = (state.serverSettingsAutomod || []).map(function (entry) {
              return entry.id === rule.id ? updated.rule : entry;
            });
            state.serverSettingsAutomodError = '';
            renderServerSettings();
            showServerSettingsAlert('notice', updated.rule.enabled ? 'Rule turned on.' : 'Rule paused.');
          } catch (error) {
            toggle.disabled = false;
            state.serverSettingsAutomodError = error.message || 'Could not change that rule.';
            renderServerSettings();
            showServerSettingsAlert('error', state.serverSettingsAutomodError);
          } finally {
            state.serverSettingsBusy = false;
          }
        });
        controls.appendChild(toggle);
        var del = el('button', 'button ghost small danger', 'Delete');
        del.type = 'button';
        del.setAttribute('data-automod-delete', rule.id || '');
        del.setAttribute('aria-label', 'Delete ' + (rule.name || 'rule'));
        del.addEventListener('click', async function () {
          if (state.serverSettingsBusy) return;
          if (!window.confirm('Delete the AutoMod rule “' + (rule.name || 'rule') + '”?')) return;
          state.serverSettingsBusy = true;
          del.disabled = true;
          try {
            await api(
              '/api/guilds/' + encodeURIComponent(guild.id) + '/automod/' + encodeURIComponent(rule.id),
              { method: 'DELETE' },
            );
            state.serverSettingsAutomod = (state.serverSettingsAutomod || []).filter(function (entry) {
              return entry.id !== rule.id;
            });
            state.serverSettingsAutomodError = '';
            renderServerSettings();
            showServerSettingsAlert('notice', 'AutoMod rule deleted.');
          } catch (error) {
            del.disabled = false;
            state.serverSettingsAutomodError = error.message || 'Could not delete that rule.';
            renderServerSettings();
            showServerSettingsAlert('error', state.serverSettingsAutomodError);
          } finally {
            state.serverSettingsBusy = false;
          }
        });
        controls.appendChild(del);
        card.appendChild(controls);
        list.appendChild(card);
      });
      section.appendChild(list);
    }

    async function loadServerSettingsOnboarding() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsOnboarding = null;
      state.serverSettingsOnboardingError = '';
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/onboarding');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsOnboarding = data || null;
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsOnboarding = null;
        state.serverSettingsOnboardingError = error.message || 'Could not load onboarding.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    async function loadServerSettingsReview() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsReview = null;
      state.serverSettingsReviewError = '';
      if (!memberCanManageGuild(guild)) {
        state.serverSettingsReview = [];
        if (serverSettingsModalOpen()) renderServerSettings();
        return;
      }
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/onboarding/review');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsReview = Array.isArray(data.requests) ? data.requests : [];
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsReview = [];
        state.serverSettingsReviewError = error.message || 'Could not load join requests.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    function serverSettingsRuleRow(rule) {
      var row = el('div', 'server-settings-edit-row');
      row.setAttribute('data-rule-row', '');
      var title = document.createElement('input');
      title.setAttribute('data-rule-title', '');
      title.setAttribute('aria-label', 'Rule title');
      title.placeholder = 'Be kind';
      title.maxLength = 80;
      title.value = (rule && rule.title) || '';
      var description = document.createElement('textarea');
      description.setAttribute('data-rule-description', '');
      description.setAttribute('aria-label', 'Rule details');
      description.placeholder = 'Treat everyone with respect.';
      description.maxLength = 200;
      description.value = (rule && rule.description) || '';
      var remove = el('button', 'button ghost small', 'Remove');
      remove.type = 'button';
      remove.setAttribute('data-rule-remove', '');
      remove.addEventListener('click', function () {
        if (row.parentNode) row.parentNode.removeChild(row);
      });
      row.appendChild(title);
      row.appendChild(description);
      row.appendChild(remove);
      return row;
    }

    function serverSettingsQuestionRow(question) {
      var row = el('div', 'server-settings-edit-row server-settings-question-row');
      row.setAttribute('data-question-row', '');
      var prompt = document.createElement('input');
      prompt.setAttribute('data-question-prompt', '');
      prompt.setAttribute('aria-label', 'Question prompt');
      prompt.placeholder = 'What brings you here?';
      prompt.maxLength = 120;
      prompt.value = (question && question.prompt) || '';
      var options = document.createElement('textarea');
      options.setAttribute('data-question-options', '');
      options.setAttribute('aria-label', 'Question answers');
      options.placeholder = 'Meeting friends\nLearning\nJust browsing';
      options.value = question && Array.isArray(question.options) ? question.options.join('\n') : '';
      var remove = el('button', 'button ghost small', 'Remove');
      remove.type = 'button';
      remove.setAttribute('data-question-remove', '');
      remove.addEventListener('click', function () {
        if (row.parentNode) row.parentNode.removeChild(row);
      });
      row.appendChild(prompt);
      row.appendChild(options);
      row.appendChild(remove);
      return row;
    }

    async function refreshOnboardingData() {
      await loadServerSettingsOnboarding();
      if (state.serverSettingsReview !== null || memberCanManageGuild(activeGuild())) {
        await loadServerSettingsReview();
      }
    }

    function renderServerSettingsOnboarding(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'onboarding');
      content.appendChild(section);
      var canEdit = memberCanManageGuild(guild);
      section.appendChild(
        el(
          'p',
          'server-settings-note',
          'New members see these rules and join questions. With membership screening on, plain members must accept the rules before they can post or join voice.',
        ),
      );
      if (appendServerSettingsLoadState(section, state.serverSettingsOnboardingError, state.serverSettingsOnboarding, 'Loading onboarding…')) return;
      var data = state.serverSettingsOnboarding || {};
      var screening = Boolean(data.screeningEnabled);
      var review = Boolean(data.reviewEnabled);
      async function patchFlags(changes, message) {
        if (state.serverSettingsBusy || !canEdit) return;
        state.serverSettingsBusy = true;
        try {
          await api('/api/guilds/' + encodeURIComponent(guild.id) + '/onboarding', {
            method: 'PATCH',
            body: changes,
          });
          await refreshOnboardingData();
          showServerSettingsAlert('notice', message);
        } catch (error) {
          showServerSettingsAlert('error', error.message || 'Could not change screening.');
        } finally {
          state.serverSettingsBusy = false;
        }
      }
      function switchRow(attr, titleText, helpText, checked, ariaLabel, disabled, onClick) {
        var row = el('div', 'server-settings-switch-row');
        var info = el('div', '');
        info.appendChild(el('p', 'server-settings-card-title', titleText));
        info.appendChild(el('p', 'server-settings-card-meta', helpText));
        var sw = el('button', 'server-settings-switch');
        sw.type = 'button';
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', checked ? 'true' : 'false');
        sw.setAttribute('aria-label', ariaLabel);
        sw.setAttribute(attr, '');
        sw.disabled = disabled;
        sw.addEventListener('click', onClick);
        row.appendChild(info);
        row.appendChild(sw);
        section.appendChild(row);
        return sw;
      }
      switchRow(
        'data-onboarding-screening',
        'Require members to accept the rules',
        'Members can still read channels before they accept.',
        screening,
        'Require members to accept the rules',
        !canEdit,
        function () {
          patchFlags(
            { screeningEnabled: !screening },
            !screening ? 'Membership screening is on.' : 'Membership screening is off.',
          );
        },
      );
      switchRow(
        'data-onboarding-review',
        'Review new members before they can post',
        'New members wait for approval from staff.',
        review,
        'Review new members before they can post',
        !canEdit || !screening,
        function () {
          patchFlags(
            { reviewEnabled: !review },
            !review ? 'Join review is on.' : 'Join requests are approved automatically now.',
          );
        },
      );
      section.appendChild(el('h3', 'server-settings-heading', 'Join requests'));
      if (!canEdit) {
        section.appendChild(el('p', 'server-settings-note', 'Only staff with Manage server can answer join requests.'));
      } else if (state.serverSettingsReviewError) {
        section.appendChild(el('div', 'server-settings-empty error', state.serverSettingsReviewError));
      } else if (state.serverSettingsReview === null) {
        section.appendChild(el('div', 'server-settings-loading', 'Loading join requests…'));
      } else if (!state.serverSettingsReview.length) {
        section.appendChild(el('div', 'server-settings-empty', 'No requests are waiting.'));
      } else {
        var reviewList = el('div', 'server-settings-list');
        state.serverSettingsReview.forEach(function (request) {
          var item = el('div', 'server-settings-review-item');
          item.setAttribute('data-onboarding-review-user', request.userId || '');
          var head = el('div', 'server-settings-card-row');
          var who = el('div', '');
          var name = el('div', 'server-settings-card-title', request.displayName || request.username || 'User');
          if (request.username) name.appendChild(el('span', 'server-settings-username', ' @' + request.username));
          who.appendChild(name);
          if (request.createdAt) who.appendChild(el('div', 'server-settings-card-meta', 'Requested ' + formatTime(request.createdAt)));
          head.appendChild(who);
          var actions = el('div', 'server-settings-actions');
          var approve = el('button', 'button small', 'Approve');
          approve.type = 'button';
          approve.setAttribute('data-review-approve', request.userId || '');
          approve.setAttribute('aria-label', 'Approve ' + (request.displayName || request.username || 'request'));
          var deny = el('button', 'button ghost small', 'Deny');
          deny.type = 'button';
          deny.setAttribute('data-review-deny', request.userId || '');
          deny.setAttribute('aria-label', 'Deny ' + (request.displayName || request.username || 'request'));
          async function decide(isApprove) {
            if (state.serverSettingsBusy) return;
            state.serverSettingsBusy = true;
            approve.disabled = true;
            deny.disabled = true;
            try {
              await api(
                '/api/guilds/' +
                  encodeURIComponent(guild.id) +
                  '/onboarding/review/' +
                  encodeURIComponent(request.userId) +
                  (isApprove ? '/approve' : '/deny'),
                { method: 'POST', body: {} },
              );
              await loadServerSettingsReview();
              showServerSettingsAlert('notice', isApprove ? 'Request approved.' : 'Request denied.');
              refreshGuildFromServer(guild.id);
            } catch (error) {
              approve.disabled = false;
              deny.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not update the request.');
            } finally {
              state.serverSettingsBusy = false;
            }
          }
          approve.addEventListener('click', function () {
            decide(true);
          });
          deny.addEventListener('click', function () {
            decide(false);
          });
          actions.appendChild(approve);
          actions.appendChild(deny);
          head.appendChild(actions);
          item.appendChild(head);
          var answers = Array.isArray(request.answers) ? request.answers : [];
          answers.forEach(function (answer) {
            item.appendChild(
              el('div', 'server-settings-card-meta', String(answer.prompt || '') + ': ' + (answer.answer || '—')),
            );
          });
          reviewList.appendChild(item);
        });
        section.appendChild(reviewList);
      }
      appendServerSettingsOnboardingRules(section, guild, data, canEdit);
      appendServerSettingsOnboardingQuestions(section, guild, data, canEdit);
    }

    function appendServerSettingsOnboardingRules(section, guild, data, canEdit) {
      section.appendChild(el('h3', 'server-settings-heading', 'Rules'));
      var rules = Array.isArray(data.rules) ? data.rules : [];
      var container = el('div', 'server-settings-list');
      container.setAttribute('data-onboarding-rules', '');
      rules.forEach(function (rule) {
        container.appendChild(serverSettingsRuleRow(rule));
      });
      section.appendChild(container);
      if (!canEdit) {
        if (!rules.length) section.appendChild(el('div', 'server-settings-empty', 'No rules yet.'));
        return;
      }
      var actions = el('div', 'server-settings-actions');
      var add = el('button', 'button ghost small', 'Add rule');
      add.type = 'button';
      add.setAttribute('data-rule-add', '');
      add.addEventListener('click', function () {
        var row = serverSettingsRuleRow({ title: '', description: '' });
        container.appendChild(row);
        var input = $('[data-rule-title]', row);
        if (input) input.focus();
      });
      var save = el('button', 'button small', 'Save rules');
      save.type = 'button';
      save.setAttribute('data-rules-save', '');
      save.addEventListener('click', async function () {
        if (state.serverSettingsBusy) return;
        var payload = [];
        var titles = $all('[data-rule-title]', container);
        var descriptions = $all('[data-rule-description]', container);
        for (var i = 0; i < titles.length; i += 1) {
          var title = titles[i].value.trim();
          if (!title) {
            showServerSettingsAlert('error', 'Give every rule a title, or remove the empty rule.');
            return;
          }
          payload.push({ title: title, description: descriptions[i] ? descriptions[i].value.trim() : '' });
        }
        state.serverSettingsBusy = true;
        save.disabled = true;
        try {
          await api('/api/guilds/' + encodeURIComponent(guild.id) + '/onboarding/rules', {
            method: 'PUT',
            body: { rules: payload },
          });
          await refreshOnboardingData();
          showServerSettingsAlert('notice', 'Server rules saved.');
        } catch (error) {
          save.disabled = false;
          showServerSettingsAlert('error', error.message || 'Could not save the rules.');
        } finally {
          state.serverSettingsBusy = false;
        }
      });
      actions.appendChild(add);
      actions.appendChild(save);
      section.appendChild(actions);
    }

    function appendServerSettingsOnboardingQuestions(section, guild, data, canEdit) {
      section.appendChild(el('h3', 'server-settings-heading', 'Join questions'));
      var questions = Array.isArray(data.questions) ? data.questions : [];
      var container = el('div', 'server-settings-list');
      container.setAttribute('data-onboarding-questions', '');
      questions.forEach(function (question) {
        container.appendChild(serverSettingsQuestionRow(question));
      });
      section.appendChild(container);
      if (!canEdit) {
        if (!questions.length) section.appendChild(el('div', 'server-settings-empty', 'No join questions yet.'));
        return;
      }
      var actions = el('div', 'server-settings-actions');
      var add = el('button', 'button ghost small', 'Add question');
      add.type = 'button';
      add.setAttribute('data-question-add', '');
      add.addEventListener('click', function () {
        var row = serverSettingsQuestionRow({ prompt: '', options: [] });
        container.appendChild(row);
        var input = $('[data-question-prompt]', row);
        if (input) input.focus();
      });
      var save = el('button', 'button small', 'Save questions');
      save.type = 'button';
      save.setAttribute('data-questions-save', '');
      save.addEventListener('click', async function () {
        if (state.serverSettingsBusy) return;
        var prompts = $all('[data-question-prompt]', container);
        var optionBoxes = $all('[data-question-options]', container);
        var payload = [];
        for (var i = 0; i < prompts.length; i += 1) {
          var prompt = prompts[i].value.trim();
          if (!prompt) {
            showServerSettingsAlert('error', 'Question ' + (i + 1) + ' needs a prompt.');
            return;
          }
          var options = String(optionBoxes[i] ? optionBoxes[i].value : '')
            .split(/\r?\n/)
            .map(function (line) {
              return line.trim();
            })
            .filter(Boolean);
          if (options.length < 2 || options.length > 6) {
            showServerSettingsAlert('error', 'Question ' + (i + 1) + ' needs 2 to 6 answers, one per line.');
            return;
          }
          payload.push({ prompt: prompt, options: options });
        }
        state.serverSettingsBusy = true;
        save.disabled = true;
        try {
          await api('/api/guilds/' + encodeURIComponent(guild.id) + '/onboarding/questions', {
            method: 'PUT',
            body: { questions: payload },
          });
          await refreshOnboardingData();
          showServerSettingsAlert('notice', 'Join questions saved.');
        } catch (error) {
          save.disabled = false;
          showServerSettingsAlert('error', error.message || 'Could not save the questions.');
        } finally {
          state.serverSettingsBusy = false;
        }
      });
      actions.appendChild(add);
      actions.appendChild(save);
      section.appendChild(actions);
    }

    async function loadServerSettingsWelcome() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsWelcome = null;
      state.serverSettingsWelcomeError = '';
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/welcome');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsWelcome = data || null;
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsWelcome = null;
        state.serverSettingsWelcomeError = error.message || 'Could not load the welcome screen.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    async function loadServerSettingsWebhooks() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsWebhooks = null;
      state.serverSettingsWebhooksError = '';
      if (!memberCanManageGuild(guild)) {
        state.serverSettingsWebhooks = [];
        if (serverSettingsModalOpen()) renderServerSettings();
        return;
      }
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/webhooks');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsWebhooks = Array.isArray(data.webhooks) ? data.webhooks : [];
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsWebhooks = [];
        state.serverSettingsWebhooksError = error.message || 'Could not load webhooks.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    async function loadServerSettingsEvents() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsEvents = null;
      state.serverSettingsEventsError = '';
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/events');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsEvents = Array.isArray(data.events) ? data.events : [];
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsEvents = [];
        state.serverSettingsEventsError = error.message || 'Could not load events.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    async function loadServerSettingsInvites() {
      var guild = activeGuild();
      if (!guild) return;
      var guildId = guild.id;
      state.serverSettingsInvites = null;
      state.serverSettingsInvitesError = '';
      state.serverSettingsEmails = null;
      state.serverSettingsEmailsError = '';
      if (!memberIsServerAdmin(guild)) {
        state.serverSettingsInvites = [];
        state.serverSettingsEmails = [];
        if (serverSettingsModalOpen()) renderServerSettings();
        return;
      }
      if (serverSettingsModalOpen()) renderServerSettings();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/settings');
        var current = activeGuild();
        if (!current || current.id !== guildId) return;
        state.serverSettingsInvites = Array.isArray(data.invites) ? data.invites : [];
      } catch (error) {
        var failed = activeGuild();
        if (!failed || failed.id !== guildId) return;
        state.serverSettingsInvites = [];
        state.serverSettingsInvitesError = error.message || 'Could not load invites.';
      }
      try {
        var emails = await api('/api/guilds/' + encodeURIComponent(guildId) + '/email-invites');
        var still = activeGuild();
        if (!still || still.id !== guildId) return;
        state.serverSettingsEmails = Array.isArray(emails.invites) ? emails.invites : [];
      } catch (error) {
        var emailFailed = activeGuild();
        if (!emailFailed || emailFailed.id !== guildId) return;
        state.serverSettingsEmails = [];
        state.serverSettingsEmailsError = error.message || 'Could not load email invites.';
      }
      if (serverSettingsModalOpen()) renderServerSettings();
    }

    function renderServerSettingsWelcome(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'welcome');
      content.appendChild(section);
      section.appendChild(
        el(
          'p',
          'server-settings-note',
          'The welcome screen greets new members with a short description and up to 8 featured channels.',
        ),
      );
      if (appendServerSettingsLoadState(section, state.serverSettingsWelcomeError, state.serverSettingsWelcome, 'Loading welcome screen…')) return;
      var data = state.serverSettingsWelcome || {};
      var canEdit = memberCanManageGuild(guild) && data.canEdit !== false;
      if (!canEdit) {
        section.appendChild(el('div', 'server-settings-empty', data.enabled ? 'Welcome screen is on.' : 'Welcome screen is off.'));
        if (data.description) section.appendChild(el('p', 'server-settings-note', data.description));
        var shownChannels = Array.isArray(data.channels) ? data.channels : [];
        if (shownChannels.length) {
          var shownList = el('div', 'server-settings-list');
          shownChannels.forEach(function (channel) {
            shownList.appendChild(
              el(
                'div',
                'server-settings-card',
                '#' + (channel.name || 'channel') + (channel.description ? ' — ' + channel.description : ''),
              ),
            );
          });
          section.appendChild(shownList);
        }
        section.appendChild(el('p', 'server-settings-note', 'Only staff with Manage server can change this.'));
        return;
      }
      var form = el('form', 'server-settings-form');
      form.setAttribute('data-welcome-form', '');
      var toggleLabel = el('label', 'server-settings-check');
      var enabledInput = document.createElement('input');
      enabledInput.type = 'checkbox';
      enabledInput.setAttribute('data-welcome-enabled', '');
      enabledInput.checked = Boolean(data.enabled);
      toggleLabel.appendChild(enabledInput);
      toggleLabel.appendChild(document.createTextNode(' Show the welcome screen'));
      form.appendChild(toggleLabel);
      var description = document.createElement('textarea');
      description.setAttribute('data-welcome-description', '');
      description.setAttribute('aria-label', 'Welcome description');
      description.rows = 3;
      description.maxLength = 300;
      description.placeholder = 'Tell new members what this server is about.';
      description.value = data.description || '';
      form.appendChild(serverSettingsField('Welcome description', description));
      form.appendChild(el('div', 'server-settings-heading', 'Featured channels'));
      form.appendChild(el('p', 'server-settings-note', 'Pick up to 8 channels and add a short note for each.'));
      var picked = {};
      (Array.isArray(data.channels) ? data.channels : []).forEach(function (channel) {
        picked[channel.id] = channel.description || '';
      });
      var eligible = (guild.channels || []).filter(function (channel) {
        return channel && ['text', 'forum', 'voice', 'stage'].indexOf(channel.type) !== -1;
      });
      if (!eligible.length) {
        form.appendChild(el('div', 'server-settings-empty', 'This server has no channels to feature yet.'));
      }
      var featured = el('div', 'server-settings-list');
      function syncWelcomeChannelLimit() {
        var boxes = $all('[data-welcome-channel]', featured);
        var checkedCount = boxes.filter(function (box) {
          return box.checked;
        }).length;
        boxes.forEach(function (box) {
          box.disabled = !box.checked && checkedCount >= 8;
        });
      }
      eligible.forEach(function (channel) {
        var row = el('div', 'server-settings-welcome-channel');
        var label = el('label', '');
        var box = document.createElement('input');
        box.type = 'checkbox';
        box.setAttribute('data-welcome-channel', channel.id);
        box.checked = Object.prototype.hasOwnProperty.call(picked, channel.id);
        label.appendChild(box);
        label.appendChild(document.createTextNode(' #' + (channel.name || 'channel') + ' (' + (channel.type || 'text') + ')'));
        row.appendChild(label);
        var note = document.createElement('input');
        note.type = 'text';
        note.setAttribute('data-welcome-channel-description', channel.id);
        note.setAttribute('aria-label', 'Description for ' + (channel.name || 'channel'));
        note.maxLength = 120;
        note.placeholder = 'What happens here?';
        note.value = picked[channel.id] || '';
        note.disabled = !box.checked;
        box.addEventListener('change', function () {
          note.disabled = !box.checked;
          if (box.checked) note.focus();
          syncWelcomeChannelLimit();
        });
        row.appendChild(note);
        featured.appendChild(row);
      });
      syncWelcomeChannelLimit();
      form.appendChild(featured);
      var save = el('button', 'button small', 'Save welcome screen');
      save.type = 'submit';
      save.setAttribute('data-welcome-save', '');
      form.appendChild(save);
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (state.serverSettingsBusy) return;
        var channels = [];
        eligible.forEach(function (channel) {
          var box = $('[data-welcome-channel="' + channel.id + '"]', form);
          if (!box || !box.checked) return;
          var note = $('[data-welcome-channel-description="' + channel.id + '"]', form);
          channels.push({ channelId: channel.id, description: note ? note.value.trim() : '' });
        });
        state.serverSettingsBusy = true;
        save.disabled = true;
        try {
          await api('/api/guilds/' + encodeURIComponent(guild.id) + '/welcome', {
            method: 'PUT',
            body: { enabled: enabledInput.checked, description: description.value, channels: channels },
          });
          await loadServerSettingsWelcome();
          showServerSettingsAlert('notice', 'Welcome screen saved.');
        } catch (error) {
          save.disabled = false;
          showServerSettingsAlert('error', error.message || 'Could not save the welcome screen.');
        } finally {
          state.serverSettingsBusy = false;
        }
      });
      section.appendChild(form);
    }

    function renderServerSettingsWebhooks(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'webhooks');
      content.appendChild(section);
      section.appendChild(
        el(
          'p',
          'server-settings-note',
          'Let other services post messages and embeds into a text channel with a private URL. The token is shown only when you create or rotate it.',
        ),
      );
      if (!memberCanManageGuild(guild)) {
        section.appendChild(el('div', 'server-settings-empty', 'Only staff with Manage server can manage webhooks.'));
        return;
      }
      if (appendServerSettingsLoadState(section, state.serverSettingsWebhooksError, state.serverSettingsWebhooks, 'Loading webhooks…')) return;
      var rows = state.serverSettingsWebhooks || [];
      var textChannels = (guild.channels || []).filter(function (channel) {
        return channel && channel.type === 'text';
      });
      var form = el('form', 'server-settings-form');
      form.setAttribute('data-webhook-form', '');
      var nameInput = document.createElement('input');
      nameInput.setAttribute('data-webhook-name', '');
      nameInput.setAttribute('aria-label', 'Webhook name');
      nameInput.maxLength = 80;
      nameInput.placeholder = 'Build monitor';
      form.appendChild(serverSettingsField('Webhook name', nameInput));
      var channelSelect = document.createElement('select');
      channelSelect.setAttribute('data-webhook-channel', '');
      channelSelect.setAttribute('aria-label', 'Webhook channel');
      textChannels.forEach(function (channel) {
        var option = document.createElement('option');
        option.value = channel.id;
        option.textContent = '#' + (channel.name || 'channel');
        channelSelect.appendChild(option);
      });
      if (!textChannels.length) {
        var none = document.createElement('option');
        none.value = '';
        none.textContent = 'No text channels';
        channelSelect.appendChild(none);
      }
      form.appendChild(serverSettingsField('Channel', channelSelect));
      var createButton = el('button', 'button small', 'Create webhook');
      createButton.type = 'submit';
      createButton.setAttribute('data-webhook-create', '');
      createButton.disabled = !textChannels.length;
      form.appendChild(createButton);
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (state.serverSettingsBusy) return;
        var name = nameInput.value.trim();
        if (!name) {
          showServerSettingsAlert('error', 'Give the webhook a name.');
          return;
        }
        if (!channelSelect.value) {
          showServerSettingsAlert('error', 'Make a text channel first.');
          return;
        }
        state.serverSettingsBusy = true;
        createButton.disabled = true;
        try {
          var result = await api('/api/guilds/' + encodeURIComponent(guild.id) + '/webhooks', {
            method: 'POST',
            body: { name: name, channelId: channelSelect.value },
          });
          state.serverSettingsWebhookUrl = result && result.url ? window.location.origin + result.url : '';
          await loadServerSettingsWebhooks();
          showServerSettingsAlert('notice', 'Webhook created.');
        } catch (error) {
          showServerSettingsAlert('error', error.message || 'Could not create the webhook.');
        } finally {
          state.serverSettingsBusy = false;
          createButton.disabled = false;
        }
      });
      section.appendChild(form);
      if (state.serverSettingsWebhookUrl) {
        var banner = el('div', 'server-settings-banner');
        banner.setAttribute('data-webhook-url-box', '');
        banner.appendChild(el('div', 'server-settings-card-title', 'Copy this URL now'));
        banner.appendChild(el('div', 'server-settings-card-meta', 'The token in the URL is shown only here. Rotate the token to get a new one.'));
        var urlRow = el('div', 'server-settings-actions');
        var urlInput = document.createElement('input');
        urlInput.type = 'text';
        urlInput.readOnly = true;
        urlInput.className = 'server-settings-url';
        urlInput.setAttribute('data-webhook-url', '');
        urlInput.setAttribute('aria-label', 'Webhook URL');
        urlInput.value = state.serverSettingsWebhookUrl;
        urlRow.appendChild(urlInput);
        var copy = el('button', 'button ghost small', 'Copy');
        copy.type = 'button';
        copy.setAttribute('data-webhook-copy', '');
        copy.addEventListener('click', function () {
          copyTextValue(urlInput.value, 'Webhook URL copied.');
        });
        urlRow.appendChild(copy);
        banner.appendChild(urlRow);
        section.appendChild(banner);
      }
      section.appendChild(el('h3', 'server-settings-heading', 'Server webhooks'));
      if (!rows.length) {
        section.appendChild(el('div', 'server-settings-empty', 'No webhooks yet.'));
        return;
      }
      var list = el('div', 'server-settings-list');
      rows.forEach(function (webhook) {
        var card = el('div', 'server-settings-card server-settings-webhook');
        card.setAttribute('data-webhook-id', webhook.id || '');
        var head = el('div', 'server-settings-card-head');
        head.appendChild(el('span', 'server-settings-card-title', webhook.name || 'Webhook'));
        if (webhook.channelName) head.appendChild(el('span', 'server-settings-tag', '#' + webhook.channelName));
        card.appendChild(head);
        card.appendChild(el('div', 'server-settings-card-meta', 'Created ' + (formatTime(webhook.createdAt) || 'recently')));
        var actions = el('div', 'server-settings-actions');
        var rotate = el('button', 'button ghost small', 'Rotate token');
        rotate.type = 'button';
        rotate.setAttribute('data-webhook-rotate', webhook.id || '');
        rotate.addEventListener('click', async function () {
          if (state.serverSettingsBusy) return;
          state.serverSettingsBusy = true;
          rotate.disabled = true;
          try {
            var result = await api(
              '/api/guilds/' + encodeURIComponent(guild.id) + '/webhooks/' + encodeURIComponent(webhook.id) + '/rotate',
              { method: 'POST', body: {} },
            );
            state.serverSettingsWebhookUrl = result && result.url ? window.location.origin + result.url : '';
            renderServerSettings();
            showServerSettingsAlert('notice', 'Webhook token rotated. The old URL no longer works.');
          } catch (error) {
            rotate.disabled = false;
            showServerSettingsAlert('error', error.message || 'Could not rotate the token.');
          } finally {
            state.serverSettingsBusy = false;
          }
        });
        var del = el('button', 'button ghost small', 'Delete');
        del.type = 'button';
        del.setAttribute('data-webhook-delete', webhook.id || '');
        del.addEventListener('click', async function () {
          if (state.serverSettingsBusy) return;
          if (!window.confirm('Delete the webhook ' + (webhook.name || '') + '?')) return;
          state.serverSettingsBusy = true;
          del.disabled = true;
          try {
            await api(
              '/api/guilds/' + encodeURIComponent(guild.id) + '/webhooks/' + encodeURIComponent(webhook.id),
              { method: 'DELETE' },
            );
            await loadServerSettingsWebhooks();
            showServerSettingsAlert('notice', 'Webhook deleted.');
          } catch (error) {
            del.disabled = false;
            showServerSettingsAlert('error', error.message || 'Could not delete the webhook.');
          } finally {
            state.serverSettingsBusy = false;
          }
        });
        actions.appendChild(rotate);
        actions.appendChild(del);
        card.appendChild(actions);
        list.appendChild(card);
      });
      section.appendChild(list);
    }

    function renderServerSettingsEvents(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'events');
      content.appendChild(section);
      var canManage = memberCanManageGuild(guild);
      section.appendChild(
        el(
          'p',
          'server-settings-note',
          'Plan voice calls, watch parties and other times to meet. Members can mark themselves interested or going.',
        ),
      );
      if (appendServerSettingsLoadState(section, state.serverSettingsEventsError, state.serverSettingsEvents, 'Loading events…')) return;
      var rows = state.serverSettingsEvents || [];
      var form = null;
      var titleInput = null;
      var descInput = null;
      var startInput = null;
      var endInput = null;
      var locationInput = null;
      var channelSelect = null;
      var saveButton = null;
      var cancelButton = null;
      function resetEventForm() {
        if (!form) return;
        form.setAttribute('data-event-id', '');
        titleInput.value = '';
        descInput.value = '';
        locationInput.value = '';
        channelSelect.value = '';
        var times = defaultEventTimes();
        startInput.value = datetimeLocalValue(times.start);
        endInput.value = datetimeLocalValue(times.end);
        saveButton.textContent = 'Create event';
        cancelButton.hidden = true;
      }
      if (canManage) {
        form = el('form', 'server-settings-form');
        form.setAttribute('data-event-form', '');
        titleInput = document.createElement('input');
        titleInput.setAttribute('data-event-title', '');
        titleInput.placeholder = 'Game night';
        titleInput.maxLength = 80;
        form.appendChild(serverSettingsField('Title', titleInput));
        descInput = document.createElement('textarea');
        descInput.setAttribute('data-event-description', '');
        descInput.rows = 2;
        descInput.maxLength = 500;
        descInput.placeholder = 'What will you do?';
        form.appendChild(serverSettingsField('Description', descInput));
        var timeRow = el('div', 'server-settings-row');
        startInput = document.createElement('input');
        startInput.type = 'datetime-local';
        startInput.setAttribute('data-event-starts', '');
        endInput = document.createElement('input');
        endInput.type = 'datetime-local';
        endInput.setAttribute('data-event-ends', '');
        timeRow.appendChild(serverSettingsField('Starts', startInput));
        timeRow.appendChild(serverSettingsField('Ends', endInput));
        form.appendChild(timeRow);
        var placeRow = el('div', 'server-settings-row');
        locationInput = document.createElement('input');
        locationInput.setAttribute('data-event-location', '');
        locationInput.placeholder = 'Voice room, lobby or other place';
        locationInput.maxLength = 120;
        placeRow.appendChild(serverSettingsField('Place', locationInput));
        channelSelect = document.createElement('select');
        channelSelect.setAttribute('data-event-channel', '');
        var noChannel = document.createElement('option');
        noChannel.value = '';
        noChannel.textContent = 'No channel';
        channelSelect.appendChild(noChannel);
        (guild.channels || []).forEach(function (channel) {
          if (!channel || channel.type === 'category') return;
          var option = document.createElement('option');
          option.value = channel.id;
          option.textContent = '#' + (channel.name || 'channel');
          channelSelect.appendChild(option);
        });
        placeRow.appendChild(serverSettingsField('Channel', channelSelect));
        form.appendChild(placeRow);
        var actions = el('div', 'server-settings-actions');
        saveButton = el('button', 'button small', 'Create event');
        saveButton.type = 'submit';
        saveButton.setAttribute('data-event-save', '');
        cancelButton = el('button', 'button ghost small', 'Cancel edit');
        cancelButton.type = 'button';
        cancelButton.setAttribute('data-event-cancel', '');
        cancelButton.hidden = true;
        cancelButton.addEventListener('click', function () {
          resetEventForm();
        });
        actions.appendChild(saveButton);
        actions.appendChild(cancelButton);
        form.appendChild(actions);
        resetEventForm();
        form.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (state.serverSettingsBusy) return;
          var titleValue = titleInput.value.trim();
          if (titleValue.length < 2) {
            showServerSettingsAlert('error', 'Give the event a title of at least 2 characters.');
            return;
          }
          var start = Date.parse(startInput.value);
          var end = Date.parse(endInput.value);
          if (!isFinite(start) || !isFinite(end)) {
            showServerSettingsAlert('error', 'Pick a start and end time.');
            return;
          }
          if (end <= start) {
            showServerSettingsAlert('error', 'The event must end after it starts.');
            return;
          }
          var place = locationInput.value.trim();
          var channelId = channelSelect.value || '';
          if (!channelId && !place) {
            showServerSettingsAlert('error', 'Pick a channel, or give a place for the event.');
            return;
          }
          var body = {
            title: titleValue,
            description: descInput.value.trim(),
            location: place,
            channelId: channelId || null,
            startsAt: start,
            endsAt: end,
          };
          var editingId = form.getAttribute('data-event-id') || '';
          state.serverSettingsBusy = true;
          saveButton.disabled = true;
          try {
            if (editingId) {
              await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/events/' + encodeURIComponent(editingId),
                { method: 'PATCH', body: body },
              );
            } else {
              await api('/api/guilds/' + encodeURIComponent(guild.id) + '/events', {
                method: 'POST',
                body: body,
              });
            }
            await loadServerSettingsEvents();
            showServerSettingsAlert('notice', editingId ? 'Event updated.' : 'Event created.');
          } catch (error) {
            saveButton.disabled = false;
            showServerSettingsAlert('error', error.message || 'Could not save that event.');
          } finally {
            state.serverSettingsBusy = false;
          }
        });
        section.appendChild(form);
      }
      section.appendChild(el('h3', 'server-settings-heading', 'Upcoming events'));
      if (!rows.length) {
        section.appendChild(el('div', 'server-settings-empty', 'No events yet.'));
        return;
      }
      var list = el('div', 'server-settings-list');
      rows.forEach(function (entry) {
        var card = el('div', 'server-settings-card server-settings-event');
        card.setAttribute('data-event-id', entry.id || '');
        var head = el('div', 'server-settings-card-head');
        head.appendChild(el('span', 'server-settings-card-title', entry.title || 'Event'));
        if (entry.status) head.appendChild(el('span', 'server-settings-tag', entry.status));
        card.appendChild(head);
        card.appendChild(
          el(
            'div',
            'server-settings-event-meta',
            'Starts ' + (formatTime(entry.startsAt) || 'soon') + ' · Ends ' + (formatTime(entry.endsAt) || 'later'),
          ),
        );
        if (entry.description) card.appendChild(el('div', 'server-settings-card-meta', entry.description));
        var where = [];
        if (entry.channelName) where.push('#' + entry.channelName);
        if (entry.location) where.push(entry.location);
        if (where.length) card.appendChild(el('div', 'server-settings-card-meta', 'Where: ' + where.join(' · ')));
        card.appendChild(
          el(
            'div',
            'server-settings-card-meta',
            'Interested ' + Number(entry.interestedCount || 0) + ' · Going ' + Number(entry.goingCount || 0),
          ),
        );
        var actions = el('div', 'server-settings-actions');
        var rsvpRow = el('div', 'server-settings-rsvp');
        async function rsvp(status) {
          if (state.serverSettingsBusy) return;
          state.serverSettingsBusy = true;
          try {
            var result;
            if (entry.myRsvp === status) {
              result = await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/events/' + encodeURIComponent(entry.id) + '/rsvp',
                { method: 'DELETE' },
              );
            } else {
              result = await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/events/' + encodeURIComponent(entry.id) + '/rsvp',
                { method: 'PUT', body: { status: status } },
              );
            }
            if (result && result.event) {
              state.serverSettingsEvents = rows.map(function (row) {
                return row.id === result.event.id ? result.event : row;
              });
              renderServerSettings();
            } else {
              await loadServerSettingsEvents();
            }
          } catch (error) {
            showServerSettingsAlert('error', error.message || 'Could not save your RSVP.');
          } finally {
            state.serverSettingsBusy = false;
          }
        }
        var interested = el('button', 'button ghost small', 'Interested');
        interested.type = 'button';
        interested.setAttribute('data-event-interested', entry.id || '');
        interested.classList.toggle('active', entry.myRsvp === 'interested');
        interested.addEventListener('click', function () {
          rsvp('interested');
        });
        var going = el('button', 'button ghost small', 'Going');
        going.type = 'button';
        going.setAttribute('data-event-going', entry.id || '');
        going.classList.toggle('active', entry.myRsvp === 'going');
        going.addEventListener('click', function () {
          rsvp('going');
        });
        rsvpRow.appendChild(interested);
        rsvpRow.appendChild(going);
        actions.appendChild(rsvpRow);
        if (canManage) {
          var edit = el('button', 'button ghost small', 'Edit');
          edit.type = 'button';
          edit.setAttribute('data-event-edit', entry.id || '');
          edit.addEventListener('click', function () {
            if (!form) return;
            form.setAttribute('data-event-id', entry.id || '');
            titleInput.value = entry.title || '';
            descInput.value = entry.description || '';
            locationInput.value = entry.location || '';
            channelSelect.value = entry.channelId || '';
            startInput.value = datetimeLocalValue(entry.startsAt);
            endInput.value = datetimeLocalValue(entry.endsAt);
            saveButton.textContent = 'Save event';
            cancelButton.hidden = false;
            form.scrollIntoView({ block: 'nearest' });
            titleInput.focus();
          });
          var del = el('button', 'button ghost small', 'Delete');
          del.type = 'button';
          del.setAttribute('data-event-delete', entry.id || '');
          del.addEventListener('click', async function () {
            if (state.serverSettingsBusy) return;
            if (!window.confirm('Delete "' + (entry.title || 'this event') + '"?')) return;
            state.serverSettingsBusy = true;
            del.disabled = true;
            try {
              await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/events/' + encodeURIComponent(entry.id),
                { method: 'DELETE' },
              );
              await loadServerSettingsEvents();
              showServerSettingsAlert('notice', 'Event deleted.');
            } catch (error) {
              del.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not delete that event.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          actions.appendChild(edit);
          actions.appendChild(del);
        }
        card.appendChild(actions);
        list.appendChild(card);
      });
      section.appendChild(list);
    }

    function renderServerSettingsInvites(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'invites');
      content.appendChild(section);
      section.appendChild(
        el(
          'p',
          'server-settings-note',
          'Anyone with a link can join this server. A code can have a use limit or an end time. Revoke one when it has gone too far.',
        ),
      );
      if (!memberIsServerAdmin(guild)) {
        section.appendChild(el('div', 'server-settings-empty', 'Only server owners and admins can manage invites.'));
        return;
      }
      if (appendServerSettingsLoadState(section, state.serverSettingsInvitesError, state.serverSettingsInvites, 'Loading invites…')) return;
      var invites = state.serverSettingsInvites || [];
      var form = el('form', 'server-settings-form');
      form.setAttribute('data-invite-form', '');
      form.appendChild(el('div', 'server-settings-card-title', 'Limited invite'));
      var row = el('div', 'server-settings-row');
      var usesInput = document.createElement('input');
      usesInput.type = 'number';
      usesInput.min = '0';
      usesInput.max = '1000';
      usesInput.value = '10';
      usesInput.setAttribute('data-invite-max-uses', '');
      var hoursInput = document.createElement('input');
      hoursInput.type = 'number';
      hoursInput.min = '0';
      hoursInput.max = '720';
      hoursInput.value = '24';
      hoursInput.setAttribute('data-invite-expires-hours', '');
      row.appendChild(serverSettingsField('Uses (0 means no limit)', usesInput));
      row.appendChild(serverSettingsField('Ends after hours (0 means never)', hoursInput));
      form.appendChild(row);
      var formActions = el('div', 'server-settings-actions');
      var createButton = el('button', 'button small', 'Make limited invite');
      createButton.type = 'submit';
      createButton.setAttribute('data-invite-create', '');
      var rotateButton = el('button', 'button ghost small', 'Make new code');
      rotateButton.type = 'button';
      rotateButton.setAttribute('data-invite-rotate', '');
      formActions.appendChild(createButton);
      formActions.appendChild(rotateButton);
      form.appendChild(formActions);
      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (state.serverSettingsBusy) return;
        var uses = Number(usesInput.value);
        var hours = Number(hoursInput.value);
        if (!isFinite(uses) || Math.floor(uses) !== uses || uses < 0 || uses > 1000) {
          showServerSettingsAlert('error', 'Use a limit from 0 to 1000.');
          return;
        }
        if (!isFinite(hours) || hours < 0 || hours > 720) {
          showServerSettingsAlert('error', 'Use an end time from 0 to 720 hours.');
          return;
        }
        state.serverSettingsBusy = true;
        createButton.disabled = true;
        try {
          var result = await api('/api/guilds/' + encodeURIComponent(guild.id) + '/invites', {
            method: 'POST',
            body: { maxUses: uses, expiresInHours: hours },
          });
          if (!result || !result.invite) throw new Error('Could not make a code.');
          state.serverSettingsInvites = [result.invite].concat(invites);
          renderServerSettings();
          showServerSettingsAlert('notice', 'Limited invite made.');
        } catch (error) {
          createButton.disabled = false;
          showServerSettingsAlert('error', error.message || 'Could not make a code.');
        } finally {
          state.serverSettingsBusy = false;
        }
      });
      rotateButton.addEventListener('click', async function () {
        if (state.serverSettingsBusy) return;
        if (!window.confirm('Make a new code? The old one stops working at once.')) return;
        state.serverSettingsBusy = true;
        rotateButton.disabled = true;
        try {
          var result = await api('/api/guilds/' + encodeURIComponent(guild.id) + '/invite', {
            method: 'POST',
            body: { rotate: true },
          });
          if (!result || !result.code) throw new Error('Could not make a code.');
          state.serverSettingsInvites = [
            { code: result.code, uses: 0, createdAt: Date.now(), maxUses: null, expiresAt: null },
          ];
          guild.inviteCode = result.code;
          renderServerSettings();
          showServerSettingsAlert('notice', 'New invite code made. The old one is dead.');
        } catch (error) {
          rotateButton.disabled = false;
          showServerSettingsAlert('error', error.message || 'Could not make a code.');
        } finally {
          state.serverSettingsBusy = false;
        }
      });
      section.appendChild(form);
      if (!invites.length) {
        section.appendChild(el('div', 'server-settings-empty', 'No invite codes yet.'));
      } else {
        var list = el('div', 'server-settings-list');
        invites.forEach(function (invite) {
          var card = el('div', 'server-settings-card server-settings-invite');
          card.setAttribute('data-invite-code', invite.code || '');
          var head = el('div', 'server-settings-card-head');
          head.appendChild(el('span', 'server-settings-card-title', '/invite/' + (invite.code || '')));
          card.appendChild(head);
          var limitText = invite.maxUses ? 'Uses: ' + Number(invite.uses || 0) + ' / ' + invite.maxUses : 'Uses: ' + Number(invite.uses || 0) + ' (no limit)';
          limitText += invite.expiresAt ? ' · Ends ' + formatTime(invite.expiresAt) : ' · No end time';
          card.appendChild(el('div', 'server-settings-card-meta', limitText));
          var actions = el('div', 'server-settings-actions');
          var copy = el('button', 'button ghost small', 'Copy link');
          copy.type = 'button';
          copy.setAttribute('data-invite-copy', invite.code || '');
          copy.addEventListener('click', function () {
            copyTextValue(guildInviteLink(invite.code), 'Invite link copied.');
          });
          var revoke = el('button', 'button ghost small', 'Revoke');
          revoke.type = 'button';
          revoke.setAttribute('data-invite-revoke', invite.code || '');
          revoke.addEventListener('click', async function () {
            if (state.serverSettingsBusy) return;
            if (!window.confirm('Revoke this code? Anyone with the link cannot join with it.')) return;
            state.serverSettingsBusy = true;
            revoke.disabled = true;
            try {
              await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/invites/' + encodeURIComponent(invite.code),
                { method: 'DELETE' },
              );
              state.serverSettingsInvites = invites.filter(function (entry) {
                return entry.code !== invite.code;
              });
              renderServerSettings();
              showServerSettingsAlert('notice', 'Invite revoked.');
            } catch (error) {
              revoke.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not revoke it.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          actions.appendChild(copy);
          actions.appendChild(revoke);
          card.appendChild(actions);
          list.appendChild(card);
        });
        section.appendChild(list);
      }
      section.appendChild(el('h3', 'server-settings-heading', 'Invite by email'));
      section.appendChild(
        el('p', 'server-settings-note', 'The invitee gets a link. It works once, then it stops. Email needs the mail service on this server.'),
      );
      var emailForm = el('form', 'server-settings-form');
      emailForm.setAttribute('data-email-invite-form', '');
      var emailInput = document.createElement('input');
      emailInput.type = 'email';
      emailInput.setAttribute('data-email-invite-address', '');
      emailInput.setAttribute('aria-label', 'Email address to invite');
      emailInput.placeholder = 'name@example.com';
      emailInput.maxLength = 254;
      emailForm.appendChild(serverSettingsField('Email address', emailInput));
      var sendButton = el('button', 'button small', 'Send invite');
      sendButton.type = 'submit';
      sendButton.setAttribute('data-email-invite-send', '');
      emailForm.appendChild(sendButton);
      emailForm.addEventListener('submit', async function (event) {
        event.preventDefault();
        if (state.serverSettingsBusy) return;
        var address = emailInput.value.trim();
        if (!address) return;
        state.serverSettingsBusy = true;
        sendButton.disabled = true;
        try {
          var result = await api('/api/guilds/' + encodeURIComponent(guild.id) + '/email-invites', {
            method: 'POST',
            body: { email: address },
          });
          if (!result || !result.invite) throw new Error('Could not send the invitation.');
          state.serverSettingsEmails = [result.invite].concat(state.serverSettingsEmails || []);
          renderServerSettings();
          showServerSettingsAlert('notice', 'Invitation sent to ' + result.invite.email + '.');
        } catch (error) {
          sendButton.disabled = false;
          showServerSettingsAlert('error', error.message || 'Could not send it.');
        } finally {
          state.serverSettingsBusy = false;
        }
      });
      section.appendChild(emailForm);
      if (state.serverSettingsEmailsError) {
        section.appendChild(el('div', 'server-settings-empty error', state.serverSettingsEmailsError));
      } else if (state.serverSettingsEmails === null) {
        section.appendChild(el('div', 'server-settings-loading', 'Loading email invites…'));
      } else if (!state.serverSettingsEmails.length) {
        section.appendChild(el('div', 'server-settings-empty', 'No email invitations yet.'));
      } else {
        var emailList = el('div', 'server-settings-list');
        state.serverSettingsEmails.forEach(function (entry) {
          var emailRow = el('div', 'server-settings-email-row server-settings-card-row');
          emailRow.setAttribute('data-email-invite-id', entry.id || '');
          emailRow.appendChild(el('span', 'server-settings-card-meta', entry.email || ''));
          var status = el('span', 'server-settings-tag', entry.acceptedAt ? 'Joined' : 'Pending');
          emailRow.appendChild(status);
          if (!entry.acceptedAt) {
            var cancel = el('button', 'button ghost small', 'Cancel');
            cancel.type = 'button';
            cancel.setAttribute('data-email-invite-cancel', entry.id || '');
            cancel.addEventListener('click', async function () {
              if (state.serverSettingsBusy) return;
              if (!window.confirm('Cancel this invitation? The link stops working.')) return;
              state.serverSettingsBusy = true;
              cancel.disabled = true;
              try {
                await api(
                  '/api/guilds/' + encodeURIComponent(guild.id) + '/email-invites/' + encodeURIComponent(entry.id),
                  { method: 'DELETE' },
                );
                state.serverSettingsEmails = state.serverSettingsEmails.filter(function (item) {
                  return item.id !== entry.id;
                });
                renderServerSettings();
                showServerSettingsAlert('notice', 'Invitation cancelled.');
              } catch (error) {
                cancel.disabled = false;
                showServerSettingsAlert('error', error.message || 'Could not cancel it.');
              } finally {
                state.serverSettingsBusy = false;
              }
            });
            emailRow.appendChild(cancel);
          }
          emailList.appendChild(emailRow);
        });
        section.appendChild(emailList);
      }
      section.appendChild(
        el('p', 'server-settings-note', 'A member can still make a code from the invite dialog. Revoking here stops the old one.'),
      );
    }

    function removeGuildLocally(guildId) {
      var removedGuild = null;
      state.guilds = state.guilds.filter(function (entry) {
        if (entry && entry.id === guildId) {
          removedGuild = entry;
          return false;
        }
        return true;
      });
      if (!removedGuild) return null;
      if (state.activeGuildId === guildId) {
        state.activeGuildId = null;
        state.activeChannelId = null;
        state.messages = [];
        state.sidePanel = null;
        if (serverSettingsModalOpen()) closeServerSettings();
        if (state.guilds.length) {
          state.view = 'guild';
          selectGuild(state.guilds[0].id);
        } else {
          history.replaceState(null, '', '/app');
          renderAll();
        }
      } else {
        renderGuildRail();
        if (serverSettingsModalOpen()) renderServerSettings();
      }
      return removedGuild;
    }

    function renderServerSettingsDanger(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'danger');
      content.appendChild(section);
      var owner = memberIsServerOwner(guild);
      var leaveCard = el('div', 'server-settings-card server-settings-danger-leave');
      leaveCard.setAttribute('data-danger-leave-card', '');
      leaveCard.appendChild(el('div', 'server-settings-card-title', 'Leave this server'));
      leaveCard.appendChild(
        el(
          'div',
          'server-settings-card-meta',
          owner
            ? 'The owner cannot leave. Hand the server to someone else first.'
            : 'Your messages stay. You need a new invite to come back.',
        ),
      );
      var leave = el('button', 'button ghost small', 'Leave server');
      leave.type = 'button';
      leave.setAttribute('data-danger-leave', '');
      leave.disabled = owner || state.serverSettingsBusy;
      leave.addEventListener('click', async function () {
        if (state.serverSettingsBusy || owner) return;
        if (!window.confirm('Leave ' + (guild.name || 'this server') + '? You can rejoin with an invite.')) return;
        state.serverSettingsBusy = true;
        leave.disabled = true;
        try {
          await api('/api/guilds/' + encodeURIComponent(guild.id) + '/leave', { method: 'POST', body: {} });
          removeGuildLocally(guild.id);
          pushToast('You left the server.', 'info');
        } catch (error) {
          leave.disabled = false;
          showServerSettingsAlert('error', error.message || 'Could not leave.');
        } finally {
          state.serverSettingsBusy = false;
        }
      });
      leaveCard.appendChild(leave);
      section.appendChild(leaveCard);
      if (owner) {
        var deleteCard = el('div', 'server-settings-card server-settings-danger-card');
        deleteCard.setAttribute('data-danger-delete-card', '');
        deleteCard.appendChild(el('div', 'server-settings-card-title', 'Delete this server'));
        deleteCard.appendChild(
          el(
            'div',
            'server-settings-card-meta',
            'Every channel, message, invite and role is removed for everyone. There is no undo and no export.',
          ),
        );
        var destroy = el('button', 'button danger small', 'Delete ' + (guild.name || 'server'));
        destroy.type = 'button';
        destroy.setAttribute('data-danger-delete', '');
        destroy.disabled = state.serverSettingsBusy;
        destroy.addEventListener('click', async function () {
          if (state.serverSettingsBusy) return;
          if (!window.confirm('Delete ' + (guild.name || 'this server') + ' for everyone? All channels and messages go. This cannot be undone.')) return;
          state.serverSettingsBusy = true;
          destroy.disabled = true;
          try {
            await api('/api/guilds/' + encodeURIComponent(guild.id), { method: 'DELETE' });
            removeGuildLocally(guild.id);
            pushToast('Server deleted.', 'info');
          } catch (error) {
            destroy.disabled = false;
            showServerSettingsAlert('error', error.message || 'Could not delete it.');
          } finally {
            state.serverSettingsBusy = false;
          }
        });
        deleteCard.appendChild(destroy);
        section.appendChild(deleteCard);
      }
    }

    function renderServerSettingsRoles(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'roles');
      if (state.serverSettingsRolesError) {
        section.appendChild(el('div', 'server-settings-empty error', state.serverSettingsRolesError));
        content.appendChild(section);
        return;
      }
      if (state.serverSettingsRoles === null) {
        section.appendChild(el('div', 'server-settings-loading', 'Loading roles…'));
        content.appendChild(section);
        return;
      }
      var roles = state.serverSettingsRoles || [];
      var builtIn = roles.filter(function (role) {
        return role && (role.id === 'owner' || role.id === 'admin' || role.id === 'member');
      });
      var made = serverSettingsCustomRoles(roles).sort(function (left, right) {
        return Number(right.position || 0) - Number(left.position || 0);
      });
      var canManageRoles = memberCanManageRoles(guild);
      async function moveMadeRole(role, step) {
        if (state.serverSettingsBusy) return;
        var index = -1;
        for (var mi = 0; mi < made.length; mi += 1) {
          if (made[mi].id === role.id) {
            index = mi;
            break;
          }
        }
        var other = index + step;
        if (index < 0 || other < 0 || other >= made.length) return;
        var ids = made.map(function (entry) {
          return entry.id;
        });
        var swap = ids[index];
        ids[index] = ids[other];
        ids[other] = swap;
        state.serverSettingsBusy = true;
        renderServerSettings();
        try {
          await api('/api/guilds/' + encodeURIComponent(guild.id) + '/roles/order', {
            method: 'PUT',
            body: { ids: ids },
          });
          await loadServerSettingsRoles();
          showServerSettingsAlert('notice', 'Role order saved.');
        } catch (error) {
          showServerSettingsAlert('error', error.message || 'Could not move that role.');
        } finally {
          state.serverSettingsBusy = false;
        }
      }
      section.appendChild(
        el(
          'p',
          'server-settings-note',
          canManageRoles
            ? 'Made roles grant a small set of powers. Assign them to people in the Members tab.'
            : 'Only staff with Manage roles can change roles.',
        ),
      );
      section.appendChild(el('h3', 'server-settings-heading', 'Built-in roles'));
      var builtList = el('div', 'server-settings-list');
      builtIn.forEach(function (role) {
        var card = el('div', 'server-settings-card server-settings-role');
        card.setAttribute('data-role-id', role.id);
        var head = el('div', 'server-settings-card-head');
        var dot = el('span', 'server-settings-dot');
        dot.style.background = safeColor(role.color);
        head.appendChild(dot);
        head.appendChild(el('span', 'server-settings-card-title', role.name || 'Role'));
        head.appendChild(
          el('span', 'server-settings-card-meta', (role.memberCount || 0) + ' member' + (role.memberCount === 1 ? '' : 's')),
        );
        card.appendChild(head);
        var perms = Array.isArray(role.permissions) ? role.permissions : [];
        card.appendChild(el('div', 'server-settings-perms', perms.length ? perms.join(', ') : 'No extra permissions'));
        builtList.appendChild(card);
      });
      section.appendChild(builtList);
      if (canManageRoles) {
        var form = el('form', 'server-settings-form');
        form.setAttribute('data-role-create-form', '');
        form.appendChild(el('h3', 'server-settings-heading', 'New role'));
        var row = el('div', 'server-settings-row');
        var nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.name = 'roleName';
        nameInput.maxLength = 24;
        nameInput.placeholder = 'Role name';
        nameInput.required = true;
        nameInput.setAttribute('data-role-new-name', '');
        var colorInput = document.createElement('input');
        colorInput.type = 'text';
        colorInput.name = 'roleColor';
        colorInput.maxLength = 9;
        colorInput.placeholder = '#5865f2';
        colorInput.setAttribute('data-role-new-color', '');
        row.appendChild(serverSettingsField('Role name', nameInput));
        row.appendChild(serverSettingsField('Role color', colorInput));
        form.appendChild(row);
        form.appendChild(el('div', 'server-settings-field-label', 'Powers'));
        var grid = el('div', 'server-settings-perm-grid');
        ROLE_PERMISSION_OPTIONS.forEach(function (option) {
          var label = el('label', 'server-settings-check');
          var box = document.createElement('input');
          box.type = 'checkbox';
          box.value = option.id;
          box.setAttribute('data-role-new-perm', option.id);
          label.appendChild(box);
          label.appendChild(document.createTextNode(' ' + option.label));
          grid.appendChild(label);
        });
        form.appendChild(grid);
        var createButton = el('button', 'button', 'Create role');
        createButton.type = 'submit';
        form.appendChild(createButton);
        form.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (state.serverSettingsBusy) return;
          var name = nameInput.value.trim();
          if (!name) {
            showServerSettingsAlert('error', 'Give the role a name.');
            return;
          }
          var permissions = $all('[data-role-new-perm]', form)
            .filter(function (box) {
              return box.checked;
            })
            .map(function (box) {
              return box.getAttribute('data-role-new-perm');
            });
          state.serverSettingsBusy = true;
          createButton.disabled = true;
          try {
            await api('/api/guilds/' + encodeURIComponent(guild.id) + '/roles', {
              method: 'POST',
              body: {
                name: name,
                color: colorInput.value.trim(),
                permissions: permissions,
              },
            });
            await loadServerSettingsRoles();
            showServerSettingsAlert('notice', 'Role created.');
          } catch (error) {
            showServerSettingsAlert('error', error.message || 'Could not create the role.');
          } finally {
            state.serverSettingsBusy = false;
            createButton.disabled = false;
          }
        });
        section.appendChild(form);
      }
      section.appendChild(el('h3', 'server-settings-heading', 'Made roles'));
      if (!made.length) {
        section.appendChild(el('div', 'server-settings-empty', 'No made roles yet.'));
      } else {
        var madeList = el('div', 'server-settings-list');
        made.forEach(function (role, index) {
          var card = el('div', 'server-settings-card server-settings-role');
          card.setAttribute('data-role-id', role.id);
          var head = el('div', 'server-settings-card-head');
          var dot = el('span', 'server-settings-dot');
          dot.style.background = safeColor(role.color);
          head.appendChild(dot);
          head.appendChild(el('span', 'server-settings-card-title', role.name || 'Role'));
          head.appendChild(
            el('span', 'server-settings-card-meta', (role.memberCount || 0) + ' member' + (role.memberCount === 1 ? '' : 's')),
          );
          card.appendChild(head);
          var perms = Array.isArray(role.permissions) ? role.permissions : [];
          card.appendChild(el('div', 'server-settings-perms', perms.length ? perms.join(', ') : 'No extra permissions'));
          if (canManageRoles) {
            if (state.serverSettingsRoleEditing === role.id) {
              var editForm = el('form', 'server-settings-form server-settings-role-edit');
              editForm.setAttribute('data-role-edit-form', role.id);
              var editRow = el('div', 'server-settings-row');
              var editName = document.createElement('input');
              editName.type = 'text';
              editName.maxLength = 24;
              editName.required = true;
              editName.value = role.name || '';
              editName.setAttribute('data-role-edit-name', '');
              var editColor = document.createElement('input');
              editColor.type = 'text';
              editColor.maxLength = 9;
              editColor.placeholder = '#5865f2';
              editColor.value = role.color || '#5865f2';
              editColor.setAttribute('data-role-edit-color', '');
              editRow.appendChild(serverSettingsField('Role name', editName));
              editRow.appendChild(serverSettingsField('Role color', editColor));
              editForm.appendChild(editRow);
              editForm.appendChild(el('div', 'server-settings-field-label', 'Powers'));
              var editGrid = el('div', 'server-settings-perm-grid');
              ROLE_PERMISSION_OPTIONS.forEach(function (option) {
                var editLabel = el('label', 'server-settings-check');
                var editBox = document.createElement('input');
                editBox.type = 'checkbox';
                editBox.value = option.id;
                editBox.checked = perms.indexOf(option.id) !== -1;
                editBox.setAttribute('data-role-edit-perm', option.id);
                editLabel.appendChild(editBox);
                editLabel.appendChild(document.createTextNode(' ' + option.label));
                editGrid.appendChild(editLabel);
              });
              editForm.appendChild(editGrid);
              var editActions = el('div', 'server-settings-actions');
              var editSave = el('button', 'button small', 'Save role');
              editSave.type = 'submit';
              editSave.setAttribute('data-role-edit-save', '');
              var editCancel = el('button', 'button ghost small', 'Cancel');
              editCancel.type = 'button';
              editCancel.setAttribute('data-role-edit-cancel', '');
              editCancel.addEventListener('click', function () {
                state.serverSettingsRoleEditing = null;
                renderServerSettings();
              });
              editActions.appendChild(editSave);
              editActions.appendChild(editCancel);
              editForm.appendChild(editActions);
              editForm.addEventListener('submit', async function (event) {
                event.preventDefault();
                if (state.serverSettingsBusy) return;
                var editNameValue = editName.value.trim();
                if (!editNameValue) {
                  showServerSettingsAlert('error', 'Give the role a name.');
                  return;
                }
                var editColorValue = editColor.value.trim();
                if (!/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(editColorValue)) {
                  showServerSettingsAlert('error', 'Pick a role color like #5865f2.');
                  return;
                }
                var editPerms = $all('[data-role-edit-perm]', editForm)
                  .filter(function (box) {
                    return box.checked;
                  })
                  .map(function (box) {
                    return box.getAttribute('data-role-edit-perm');
                  });
                state.serverSettingsBusy = true;
                editSave.disabled = true;
                try {
                  await api(
                    '/api/guilds/' + encodeURIComponent(guild.id) + '/roles/' + encodeURIComponent(role.id),
                    { method: 'PATCH', body: { name: editNameValue, color: editColorValue, permissions: editPerms } },
                  );
                  state.serverSettingsRoleEditing = null;
                  await loadServerSettingsRoles();
                  showServerSettingsAlert('notice', 'Role saved.');
                } catch (error) {
                  editSave.disabled = false;
                  showServerSettingsAlert('error', error.message || 'Could not save the role.');
                } finally {
                  state.serverSettingsBusy = false;
                }
              });
              card.appendChild(editForm);
            }
            var roleActions = el('div', 'server-settings-actions server-settings-role-actions');
            var moveUp = el('button', 'button ghost small', 'Move up');
            moveUp.type = 'button';
            moveUp.disabled = index === 0;
            moveUp.setAttribute('data-role-move-up', role.id);
            moveUp.setAttribute('aria-label', 'Move ' + (role.name || 'role') + ' up');
            moveUp.addEventListener('click', function () {
              moveMadeRole(role, -1);
            });
            var moveDown = el('button', 'button ghost small', 'Move down');
            moveDown.type = 'button';
            moveDown.disabled = index === made.length - 1;
            moveDown.setAttribute('data-role-move-down', role.id);
            moveDown.setAttribute('aria-label', 'Move ' + (role.name || 'role') + ' down');
            moveDown.addEventListener('click', function () {
              moveMadeRole(role, 1);
            });
            var edit = el('button', 'button ghost small', 'Edit');
            edit.type = 'button';
            edit.setAttribute('data-role-edit', role.id);
            edit.setAttribute('aria-label', 'Edit ' + (role.name || 'role'));
            edit.addEventListener('click', function () {
              state.serverSettingsRoleEditing = state.serverSettingsRoleEditing === role.id ? null : role.id;
              renderServerSettings();
            });
            var del = el('button', 'button ghost small danger', 'Delete');
            del.type = 'button';
            del.setAttribute('data-role-delete', role.id);
            del.addEventListener('click', async function () {
              if (state.serverSettingsBusy) return;
              state.serverSettingsBusy = true;
              del.disabled = true;
              try {
                await api(
                  '/api/guilds/' + encodeURIComponent(guild.id) + '/roles/' + encodeURIComponent(role.id),
                  { method: 'DELETE' },
                );
                await loadServerSettingsRoles();
                showServerSettingsAlert('notice', 'Role deleted.');
              } catch (error) {
                del.disabled = false;
                showServerSettingsAlert('error', error.message || 'Could not delete the role.');
              } finally {
                state.serverSettingsBusy = false;
              }
            });
            roleActions.appendChild(moveUp);
            roleActions.appendChild(moveDown);
            roleActions.appendChild(edit);
            roleActions.appendChild(del);
            card.appendChild(roleActions);
            var hoistLabel = el('label', 'server-settings-check server-settings-hoist');
            var hoistBox = document.createElement('input');
            hoistBox.type = 'checkbox';
            hoistBox.checked = Boolean(role.hoist);
            hoistBox.setAttribute('data-role-hoist', role.id);
            hoistBox.addEventListener('change', async function () {
              if (state.serverSettingsBusy) {
                hoistBox.checked = Boolean(role.hoist);
                return;
              }
              state.serverSettingsBusy = true;
              hoistBox.disabled = true;
              try {
                await api(
                  '/api/guilds/' + encodeURIComponent(guild.id) + '/roles/' + encodeURIComponent(role.id),
                  { method: 'PATCH', body: { hoist: hoistBox.checked } },
                );
                await loadServerSettingsRoles();
                showServerSettingsAlert(
                  'notice',
                  hoistBox.checked
                    ? (role.name || 'Role') + ' shows on its own.'
                    : (role.name || 'Role') + ' is back in its base group.',
                );
              } catch (error) {
                hoistBox.checked = Boolean(role.hoist);
                hoistBox.disabled = false;
                showServerSettingsAlert('error', error.message || 'Could not change that switch.');
              } finally {
                state.serverSettingsBusy = false;
              }
            });
            hoistLabel.appendChild(hoistBox);
            hoistLabel.appendChild(document.createTextNode(' Show separately'));
            card.appendChild(hoistLabel);
          }
          madeList.appendChild(card);
        });
        section.appendChild(madeList);
      }
      content.appendChild(section);
    }

    function renderServerSettingsMembers(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'members');
      section.appendChild(
        el('p', 'server-settings-note', 'Find members, set base and made roles, time people out, hand over ownership, kick or ban.'),
      );
      var allMembers = (guild.members || []).slice();
      var madeRoles = serverSettingsCustomRoles(guild.roles);
      var canManageRoles = memberCanManageRoles(guild);
      var canKick = memberHasPermission(guild, 'kickMembers');
      var canBan = memberHasPermission(guild, 'banMembers');
      var canTimeout = memberHasPermission(guild, 'timeoutMembers');
      var isOwner = memberIsServerOwner(guild);
      var isAdmin = guild.role === 'admin';
      if (!allMembers.length) {
        section.appendChild(el('div', 'server-settings-empty', 'No members in this server.'));
        content.appendChild(section);
        return;
      }
      var searchInput = document.createElement('input');
      searchInput.type = 'search';
      searchInput.placeholder = 'Find a member';
      searchInput.maxLength = 40;
      searchInput.value = String(state.serverSettingsMemberQuery || '');
      searchInput.setAttribute('data-member-search', '');
      searchInput.setAttribute('aria-label', 'Find a member');
      var list = el('div', 'server-settings-list server-settings-members-list');
      var emptyNote = el('div', 'server-settings-empty', 'No members match that search.');
      emptyNote.hidden = true;
      var initialNeedle = searchInput.value.trim().toLowerCase();
      var initialShown = 0;
      searchInput.addEventListener('input', function () {
        state.serverSettingsMemberQuery = searchInput.value;
        var needle = searchInput.value.trim().toLowerCase();
        var shown = 0;
        $all('[data-member-search-row]', list).forEach(function (row) {
          var match = !needle || row.getAttribute('data-member-search-row').indexOf(needle) !== -1;
          row.hidden = !match;
          if (match) shown += 1;
        });
        emptyNote.hidden = shown > 0;
      });
      allMembers.forEach(function (member) {
        var self = state.user && member.id === state.user.id;
        var targetOwner = member.role === 'owner';
        var mayTarget = !self && !targetOwner && (isOwner || member.role === 'member');
        var canKickTarget = mayTarget && (isOwner || isAdmin || canKick);
        var canTimeoutTarget = mayTarget && (isOwner || isAdmin || canTimeout);
        var canBanTarget = mayTarget && (isOwner || isAdmin || canBan);
        var canTransfer = isOwner && !self && !targetOwner && !member.isBot;
        var canEditNickname = self || (!self && !targetOwner && memberCanManageGuild(guild));
        var timedOut = memberTimeoutActive(member);
        var row = el('div', 'server-settings-member');
        row.setAttribute('data-settings-member', member.id || '');
        row.setAttribute('data-member-search-row', ((member.displayName || '') + ' ' + (member.username || '') + ' ' + (member.nickname || '')).toLowerCase());
        if (initialNeedle && row.getAttribute('data-member-search-row').indexOf(initialNeedle) === -1) {
          row.hidden = true;
        } else {
          initialShown += 1;
        }
        row.appendChild(avatarNode(member, 'small'));
        var info = el('div', 'server-settings-member-info');
        var nameLine = el('div', 'server-settings-member-name', memberLabel(member));
        if (member.username) nameLine.appendChild(el('span', 'server-settings-username', ' @' + member.username));
        if (self) nameLine.appendChild(el('span', 'server-settings-tag', 'you'));
        if (member.role === 'owner') nameLine.appendChild(el('span', 'server-settings-tag', 'owner'));
        if (timedOut) nameLine.appendChild(el('span', 'server-settings-tag warn', 'timed out'));
        info.appendChild(nameLine);
        var roleNames = madeRoles
          .filter(function (role) {
            return (member.roleIds || []).indexOf(role.id) !== -1;
          })
          .map(function (role) {
            return role.name;
          });
        var meta = 'Base role: ' + (member.role || 'member');
        if (roleNames.length) meta += ' · Roles: ' + roleNames.join(', ');
        info.appendChild(el('div', 'server-settings-member-meta', meta));
        if (timedOut) {
          info.appendChild(el('div', 'server-settings-member-meta', 'Timed out until ' + formatTime(member.timeoutUntil)));
        }
        row.appendChild(info);
        var controls = el('div', 'server-settings-member-controls');
        if (canManageRoles && !self && !targetOwner) {
          var roleSelect = document.createElement('select');
          roleSelect.setAttribute('data-member-base-role', member.id || '');
          roleSelect.setAttribute('aria-label', 'Base role for ' + memberLabel(member));
          ['member', 'admin'].forEach(function (value) {
            var option = document.createElement('option');
            option.value = value;
            option.textContent = value === 'admin' ? 'Admin' : 'Member';
            roleSelect.appendChild(option);
          });
          roleSelect.value = member.role === 'admin' ? 'admin' : 'member';
          roleSelect.addEventListener('change', async function () {
            if (state.serverSettingsBusy) return;
            state.serverSettingsBusy = true;
            roleSelect.disabled = true;
            try {
              var result = await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/members/' + encodeURIComponent(member.id),
                { method: 'PATCH', body: { role: roleSelect.value } },
              );
              if (result && result.member) replaceGuildMember(guild, result.member);
              renderAll();
              renderServerSettings();
              showServerSettingsAlert('notice', 'Member role saved.');
            } catch (error) {
              roleSelect.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not save the member role.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          controls.appendChild(roleSelect);
        }
        if (canEditNickname) {
          var nick = el('button', 'button ghost small', 'Nickname');
          nick.type = 'button';
          nick.setAttribute('data-member-nickname', member.id || '');
          nick.setAttribute('aria-label', 'Change nickname for ' + memberLabel(member));
          nick.addEventListener('click', async function () {
            if (state.serverSettingsBusy) return;
            var value = window.prompt('Nickname for ' + memberLabel(member) + ' (leave empty to clear)', member.nickname || '');
            if (value === null) return;
            state.serverSettingsBusy = true;
            nick.disabled = true;
            try {
              var result = await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/members/' + encodeURIComponent(member.id) + '/nickname',
                { method: 'PATCH', body: { nickname: value } },
              );
              if (result && result.member) replaceGuildMember(guild, result.member);
              renderAll();
              renderServerSettings();
              showServerSettingsAlert('notice', 'Nickname saved.');
            } catch (error) {
              nick.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not save the nickname.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          controls.appendChild(nick);
        }
        if (canTimeoutTarget) {
          var timeoutSelect = document.createElement('select');
          timeoutSelect.setAttribute('data-member-timeout', member.id || '');
          timeoutSelect.setAttribute('aria-label', 'Timeout ' + memberLabel(member));
          var timeoutPlaceholder = document.createElement('option');
          timeoutPlaceholder.value = '';
          timeoutPlaceholder.disabled = true;
          timeoutPlaceholder.textContent = 'Timeout';
          timeoutSelect.appendChild(timeoutPlaceholder);
          MEMBER_TIMEOUT_CHOICES.forEach(function (choice) {
            var option = document.createElement('option');
            option.value = String(choice.minutes);
            option.textContent = choice.label;
            timeoutSelect.appendChild(option);
          });
          if (timedOut) {
            var clearOption = document.createElement('option');
            clearOption.value = '0';
            clearOption.textContent = 'Clear timeout';
            timeoutSelect.appendChild(clearOption);
          }
          timeoutSelect.value = '';
          timeoutSelect.addEventListener('change', async function () {
            if (state.serverSettingsBusy) return;
            var minutes = Number(timeoutSelect.value);
            if (!Number.isFinite(minutes)) return;
            state.serverSettingsBusy = true;
            timeoutSelect.disabled = true;
            try {
              var result = await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/members/' + encodeURIComponent(member.id) + '/timeout',
                { method: 'PATCH', body: { minutes: minutes } },
              );
              var updated = Object.assign({}, member, {
                timeoutUntil: result && result.timeoutUntil ? result.timeoutUntil : null,
              });
              replaceGuildMember(guild, updated);
              state.membersById[updated.id] = updated;
              renderAll();
              renderServerSettings();
              showServerSettingsAlert(
                'notice',
                minutes === 0 ? memberLabel(member) + ' can speak again.' : memberLabel(member) + ' is timed out.',
              );
            } catch (error) {
              timeoutSelect.value = '';
              timeoutSelect.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not time them out.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          controls.appendChild(timeoutSelect);
        }
        if (canTransfer) {
          var transfer = el('button', 'button ghost small', 'Make owner');
          transfer.type = 'button';
          transfer.title = 'Hand over the server';
          transfer.setAttribute('data-member-transfer', member.id || '');
          transfer.setAttribute('aria-label', 'Make ' + memberLabel(member) + ' the owner');
          transfer.addEventListener('click', async function () {
            if (state.serverSettingsBusy) return;
            if (!window.confirm('Make ' + memberLabel(member) + ' the owner? You become an admin and cannot undo this yourself.')) return;
            state.serverSettingsBusy = true;
            transfer.disabled = true;
            try {
              var result = await api('/api/guilds/' + encodeURIComponent(guild.id) + '/transfer', {
                method: 'POST',
                body: { userId: member.id },
              });
              if (result && result.guild) adoptGuild(result.guild);
              renderAll();
              renderServerSettings();
              showServerSettingsAlert('notice', memberLabel(member) + ' now owns ' + (guild.name || 'the server') + '.');
            } catch (error) {
              transfer.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not hand over the server.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          controls.appendChild(transfer);
        }
        if (canBanTarget) {
          var ban = el('button', 'button ghost small danger', 'Ban');
          ban.type = 'button';
          ban.setAttribute('data-member-ban', member.id || '');
          ban.addEventListener('click', async function () {
            if (state.serverSettingsBusy) return;
            var reason = window.prompt('Why ban ' + memberLabel(member) + '? This is optional.', '');
            if (reason === null) return;
            state.serverSettingsBusy = true;
            ban.disabled = true;
            try {
              await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/bans/' + encodeURIComponent(member.id),
                { method: 'PUT', body: { reason: reason } },
              );
              removeGuildMember(guild, member.id);
              renderAll();
              renderServerSettings();
              showServerSettingsAlert('notice', 'Member banned.');
            } catch (error) {
              ban.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not ban that member.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          controls.appendChild(ban);
        }
        if (canKickTarget) {
          var kick = el('button', 'button ghost small', 'Kick');
          kick.type = 'button';
          kick.setAttribute('data-member-kick', member.id || '');
          kick.addEventListener('click', async function () {
            if (state.serverSettingsBusy) return;
            if (!window.confirm('Kick ' + memberLabel(member) + ' from this server?')) return;
            state.serverSettingsBusy = true;
            kick.disabled = true;
            try {
              await api(
                '/api/guilds/' + encodeURIComponent(guild.id) + '/members/' + encodeURIComponent(member.id),
                { method: 'DELETE' },
              );
              removeGuildMember(guild, member.id);
              renderAll();
              renderServerSettings();
              showServerSettingsAlert('notice', 'Member kicked.');
            } catch (error) {
              kick.disabled = false;
              showServerSettingsAlert('error', error.message || 'Could not kick that member.');
            } finally {
              state.serverSettingsBusy = false;
            }
          });
          controls.appendChild(kick);
        }
        if (canManageRoles && !self && !targetOwner && madeRoles.length) {
          var roleChecks = el('div', 'server-settings-member-roles');
          madeRoles.forEach(function (role) {
            var label = el('label', 'server-settings-check');
            var box = document.createElement('input');
            box.type = 'checkbox';
            box.setAttribute('data-member-role', member.id || '');
            box.setAttribute('data-role-id', role.id);
            box.checked = (member.roleIds || []).indexOf(role.id) !== -1;
            box.addEventListener('change', async function () {
              if (state.serverSettingsBusy) {
                box.checked = !box.checked;
                return;
              }
              state.serverSettingsBusy = true;
              var roleIds = [];
              $all('[data-member-role]', row).forEach(function (other) {
                if (other.checked) roleIds.push(other.getAttribute('data-role-id'));
              });
              try {
                var result = await api(
                  '/api/guilds/' + encodeURIComponent(guild.id) + '/members/' + encodeURIComponent(member.id) + '/roles',
                  { method: 'PUT', body: { roleIds: roleIds } },
                );
                member.roleIds = result && Array.isArray(result.roleIds) ? result.roleIds : roleIds;
                state.membersById[member.id] = member;
                renderAll();
                renderServerSettings();
                showServerSettingsAlert('notice', 'Member roles saved.');
              } catch (error) {
                box.checked = !box.checked;
                showServerSettingsAlert('error', error.message || 'Could not save member roles.');
              } finally {
                state.serverSettingsBusy = false;
              }
            });
            label.appendChild(box);
            label.appendChild(document.createTextNode(' ' + (role.name || 'Role')));
            roleChecks.appendChild(label);
          });
          controls.appendChild(roleChecks);
        }
        if (controls.childNodes.length) row.appendChild(controls);
        list.appendChild(row);
      });
      emptyNote.hidden = initialShown > 0;
      section.appendChild(searchInput);
      section.appendChild(emptyNote);
      section.appendChild(list);
      content.appendChild(section);
    }

    function renderServerSettingsBans(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'bans');
      if (state.serverSettingsBansError) {
        section.appendChild(el('div', 'server-settings-empty error', state.serverSettingsBansError));
        content.appendChild(section);
        return;
      }
      if (state.serverSettingsBans === null) {
        section.appendChild(el('div', 'server-settings-loading', 'Loading bans…'));
        content.appendChild(section);
        return;
      }
      var bans = state.serverSettingsBans || [];
      section.appendChild(el('p', 'server-settings-note', 'People banned from this server cannot join until you remove their ban.'));
      if (!bans.length) {
        section.appendChild(el('div', 'server-settings-empty', 'No bans yet.'));
        content.appendChild(section);
        return;
      }
      var list = el('div', 'server-settings-list');
      bans.forEach(function (entry) {
        var row = el('div', 'server-settings-ban');
        row.setAttribute('data-ban-user', entry.userId || '');
        var info = el('div', 'server-settings-member-info');
        var name = entry.displayName || entry.username || 'User';
        var title = el('div', 'server-settings-member-name', name);
        if (entry.username) title.appendChild(el('span', 'server-settings-username', ' @' + entry.username));
        info.appendChild(title);
        info.appendChild(el('div', 'server-settings-member-meta', entry.reason ? 'Reason: ' + entry.reason : 'No reason given'));
        var by = entry.bannedBy ? 'Banned by ' + entry.bannedBy : 'Banned';
        if (entry.createdAt) by += ' · ' + formatTime(entry.createdAt);
        info.appendChild(el('div', 'server-settings-member-meta', by));
        row.appendChild(info);
        var unban = el('button', 'button ghost small', 'Unban');
        unban.type = 'button';
        unban.setAttribute('data-ban-unban', entry.userId || '');
        unban.addEventListener('click', async function () {
          if (state.serverSettingsBusy) return;
          state.serverSettingsBusy = true;
          unban.disabled = true;
          try {
            await api(
              '/api/guilds/' + encodeURIComponent(guild.id) + '/bans/' + encodeURIComponent(entry.userId),
              { method: 'DELETE' },
            );
            state.serverSettingsBans = bans.filter(function (item) {
              return item.userId !== entry.userId;
            });
            renderServerSettings();
            showServerSettingsAlert('notice', 'Ban removed.');
          } catch (error) {
            unban.disabled = false;
            showServerSettingsAlert('error', error.message || 'Could not remove the ban.');
          } finally {
            state.serverSettingsBusy = false;
          }
        });
        row.appendChild(unban);
        list.appendChild(row);
      });
      section.appendChild(list);
      content.appendChild(section);
    }

    function renderServerSettingsAudit(content, guild) {
      var section = el('div', 'server-settings-section');
      section.setAttribute('data-server-settings-panel', 'audit');
      if (state.serverSettingsAuditError) {
        section.appendChild(el('div', 'server-settings-empty error', state.serverSettingsAuditError));
        content.appendChild(section);
        return;
      }
      if (state.serverSettingsAudit === null) {
        section.appendChild(el('div', 'server-settings-loading', 'Loading audit log…'));
        content.appendChild(section);
        return;
      }
      var entries = state.serverSettingsAudit || [];
      section.appendChild(el('p', 'server-settings-note', 'Recent server and moderation actions.'));
      if (!entries.length) {
        section.appendChild(el('div', 'server-settings-empty', 'No audit entries yet.'));
        content.appendChild(section);
        return;
      }
      var list = el('div', 'server-settings-list');
      entries.forEach(function (entry) {
        var row = el('div', 'server-settings-audit-row');
        row.setAttribute('data-audit-action', entry.action || '');
        var action = AUDIT_ACTION_LABELS[entry.action] || String(entry.action || 'Action').replace(/_/g, ' ');
        row.appendChild(el('div', 'server-settings-card-title', action));
        var actor = entry.actor && entry.actor.name ? entry.actor.name : 'Someone';
        var detail = actor;
        if (entry.target && entry.target.name) detail += ' → ' + entry.target.name;
        if (entry.note) detail += ' · ' + entry.note;
        if (entry.createdAt) detail += ' · ' + formatTime(entry.createdAt);
        row.appendChild(el('div', 'server-settings-card-meta', detail));
        list.appendChild(row);
      });
      section.appendChild(list);
      content.appendChild(section);
    }

    function inboxAvatar(user) {
      var node = avatarNode(user || {}, 'small');
      var dot = $('.presence-dot', node);
      if (dot && dot.parentNode) dot.parentNode.removeChild(dot);
      return node;
    }

    function showInboxAlert(kind, message) {
      var box = $('[data-inbox-alert]');
      if (!box) return;
      box.className = 'auth-alert ' + kind;
      box.textContent = message || '';
      box.hidden = !message;
    }

    function inboxModalOpen() {
      var modal = $('[data-inbox-modal]');
      return Boolean(modal && !modal.hidden);
    }

    function inboxTabCounts() {
      return {
        mentions: state.inboxMentionUnread,
        replies: state.inboxReplyUnread,
        requests: state.inboxRequests ? state.inboxRequests.length : 0,
        unread: inboxUnreadChannels().length + inboxUnreadDms().length,
      };
    }

    function renderInboxTabs() {
      var counts = inboxTabCounts();
      $all('[data-inbox-tab]').forEach(function (button) {
        var id = button.getAttribute('data-inbox-tab');
        var active = id === state.inboxTab;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
        var countNode = $('[data-inbox-count="' + id + '"]', button);
        if (!countNode) return;
        var count = Number(counts[id] || 0);
        if (count > 0) {
          countNode.textContent = count > 99 ? '99+' : String(count);
          countNode.hidden = false;
        } else {
          countNode.textContent = '';
          countNode.hidden = true;
        }
      });
    }

    function inboxEmptyState(title, body) {
      var box = el('div', 'inbox-empty');
      box.appendChild(el('strong', '', title));
      box.appendChild(el('span', '', body));
      return box;
    }

    function inboxChannelRow(item, extraText) {
      var button = el('button', 'inbox-item' + (item.readAt ? '' : ' unread'));
      button.type = 'button';
      button.setAttribute('data-inbox-open-channel', item.channelId || '');
      button.setAttribute('data-inbox-guild', item.guildId || '');
      button.appendChild(inboxAvatar(item.author || {}));
      var body = el('span', 'inbox-item-body');
      var meta = el('span', 'inbox-item-meta');
      meta.appendChild(el('span', 'inbox-item-author', memberLabel(item.author)));
      meta.appendChild(el('span', '', '#' + (item.channelName || 'channel')));
      meta.appendChild(el('span', '', (item.guildName || 'Server') + ' · ' + formatTime(item.createdAt)));
      body.appendChild(meta);
      body.appendChild(el('span', 'inbox-item-content', item.content || 'Sent a file.'));
      if (extraText !== undefined) {
        body.appendChild(el('span', 'inbox-item-extra', extraText));
      }
      button.appendChild(body);
      return button;
    }

    function renderInboxMentions(content) {
      if (state.inboxMentions === null) {
        content.appendChild(el('div', 'inbox-loading', 'Loading mentions…'));
        return;
      }
      if (state.inboxMentionsError) {
        content.appendChild(inboxEmptyState('Could not load mentions', state.inboxMentionsError));
        return;
      }
      if (!state.inboxMentions.length) {
        content.appendChild(
          inboxEmptyState('No mentions yet', 'When someone @mentions you, it waits here.'),
        );
        return;
      }
      var list = el('div', 'inbox-list');
      state.inboxMentions.forEach(function (item) {
        list.appendChild(inboxChannelRow(item));
      });
      content.appendChild(list);
    }

    function renderInboxReplies(content) {
      if (state.inboxReplies === null) {
        content.appendChild(el('div', 'inbox-loading', 'Loading replies…'));
        return;
      }
      if (!state.inboxReplies.length) {
        content.appendChild(
          inboxEmptyState('No replies yet', 'When someone replies to one of your messages, it waits here.'),
        );
        return;
      }
      var list = el('div', 'inbox-list');
      state.inboxReplies.forEach(function (item) {
        list.appendChild(
          inboxChannelRow(item, 'Replying to: ' + (item.parentContent || 'a message')),
        );
      });
      content.appendChild(list);
    }

    function renderInboxRequests(content) {
      if (state.inboxRequests === null) {
        content.appendChild(el('div', 'inbox-loading', 'Loading requests…'));
        return;
      }
      if (!state.inboxRequests.length) {
        content.appendChild(
          inboxEmptyState('No friend requests', 'When someone asks to be friends, the request waits here.'),
        );
        return;
      }
      state.inboxRequests.forEach(function (request) {
        var user = request && request.user ? request.user : {};
        var row = el('div', 'inbox-request');
        row.appendChild(inboxAvatar(user));
        var meta = el('div', 'inbox-request-meta');
        meta.appendChild(el('div', 'inbox-request-name', memberLabel(user)));
        meta.appendChild(
          el('div', 'inbox-request-sub', '@' + (user.username || 'user') + ' · ' + formatTime(request.at)),
        );
        row.appendChild(meta);
        var actions = el('div', 'inbox-request-actions');
        var busy = Boolean(state.inboxRequestBusy && state.inboxRequestBusy === user.id);
        var accept = el('button', 'button small', busy ? 'Accepting…' : 'Accept');
        accept.type = 'button';
        accept.disabled = busy;
        accept.title = 'Accept ' + memberLabel(user);
        accept.setAttribute('data-inbox-request-accept', user.id || '');
        var decline = el('button', 'button ghost small', 'Decline');
        decline.type = 'button';
        decline.disabled = busy;
        decline.setAttribute('data-inbox-request-decline', user.id || '');
        actions.appendChild(accept);
        actions.appendChild(decline);
        row.appendChild(actions);
        content.appendChild(row);
      });
    }

    function renderInboxUnread(content) {
      var channels = inboxUnreadChannels();
      var dms = inboxUnreadDms();
      if (!channels.length && !dms.length) {
        content.appendChild(
          inboxEmptyState(
            'No unread messages',
            'Channels and direct messages with something new wait here until you read them.',
          ),
        );
        return;
      }
      var head = el('div', 'inbox-unread-head');
      head.appendChild(el('span', '', channels.length + dms.length + ' with something new'));
      var markAll = el('button', 'button ghost small', 'Mark all read');
      markAll.type = 'button';
      markAll.setAttribute('data-inbox-mark-all', '');
      head.appendChild(markAll);
      content.appendChild(head);
      if (channels.length) {
        content.appendChild(el('div', 'inbox-group-title', 'Channels'));
        var channelList = el('div', 'inbox-list');
        channels.forEach(function (row) {
          var button = el('button', 'inbox-item');
          button.type = 'button';
          button.setAttribute('data-inbox-open-channel', row.channelId);
          button.setAttribute('data-inbox-guild', row.guildId);
          button.appendChild(el('span', 'inbox-channel-icon', '#'));
          var body = el('span', 'inbox-item-body');
          body.appendChild(el('span', 'inbox-item-author', '#' + row.channelName));
          body.appendChild(el('span', 'inbox-place', row.guildName));
          button.appendChild(body);
          button.appendChild(
            el('span', 'inbox-count-pill', row.count > 99 ? '99+' : String(row.count)),
          );
          channelList.appendChild(button);
        });
        content.appendChild(channelList);
      }
      if (dms.length) {
        content.appendChild(el('div', 'inbox-group-title', 'Direct messages'));
        var dmList = el('div', 'inbox-list');
        dms.forEach(function (entry) {
          var dm = entry.dm;
          var button = el('button', 'inbox-item');
          button.type = 'button';
          button.setAttribute('data-inbox-open-dm', dm.id);
          button.appendChild(
            inboxAvatar(dmAvatarMember(dm) || { displayName: dmTitle(dm), accent: '#5865f2' }),
          );
          var body = el('span', 'inbox-item-body');
          body.appendChild(el('span', 'inbox-item-author', dmTitle(dm)));
          body.appendChild(el('span', 'inbox-place', 'Direct message'));
          button.appendChild(body);
          button.appendChild(
            el('span', 'inbox-count-pill', Number(entry.unread) > 99 ? '99+' : String(entry.unread || 1)),
          );
          dmList.appendChild(button);
        });
        content.appendChild(dmList);
      }
    }

    function renderInbox() {
      var modal = $('[data-inbox-modal]');
      if (!modal) return;
      renderInboxTabs();
      var content = $('[data-inbox-content]', modal);
      if (!content) return;
      content.textContent = '';
      if (state.inboxTab === 'mentions') renderInboxMentions(content);
      else if (state.inboxTab === 'replies') renderInboxReplies(content);
      else if (state.inboxTab === 'requests') renderInboxRequests(content);
      else renderInboxUnread(content);
    }

    function markInboxRepliesRead() {
      if (state.inboxReplyUnread <= 0) return;
      var at = Date.now();
      state.inboxReplyUnread = 0;
      (state.inboxReplies || []).forEach(function (row) {
        if (!row.readAt) row.readAt = at;
      });
      api('/api/replies/read', { method: 'POST', body: {} }).catch(function () {});
    }

    function selectInboxTab(tab) {
      if (tab !== 'mentions' && tab !== 'replies' && tab !== 'requests' && tab !== 'unread') return;
      state.inboxTab = tab;
      if (tab === 'replies') markInboxRepliesRead();
      renderInbox();
    }

    async function loadInboxMentionsData(seq) {
      try {
        var data = await api('/api/mentions');
        if (seq !== state.inboxLoadSeq) return;
        state.inboxMentions = Array.isArray(data.mentions) ? data.mentions : [];
        state.inboxMentionsError = '';
        state.inboxMentionUnread = Number(data.unread || 0);
        if (
          state.inboxMentions.some(function (row) {
            return !row.readAt;
          })
        ) {
          state.inboxMentionUnread = 0;
          api('/api/mentions/read', { method: 'POST', body: {} }).catch(function () {});
        }
        if (inboxModalOpen()) renderInbox();
      } catch (error) {
        if (seq !== state.inboxLoadSeq) return;
        state.inboxMentions = [];
        state.inboxMentionsError = error.message || 'Could not load mentions.';
        if (inboxModalOpen()) renderInbox();
      }
    }

    async function loadInboxRepliesData(seq) {
      try {
        var data = await api('/api/replies');
        if (seq !== state.inboxLoadSeq) return;
        state.inboxReplies = Array.isArray(data.replies) ? data.replies : [];
        state.inboxReplyUnread = Number(data.unread || 0);
        if (state.inboxTab === 'replies') markInboxRepliesRead();
        if (inboxModalOpen()) renderInbox();
      } catch (error) {
        if (seq !== state.inboxLoadSeq) return;
        state.inboxReplies = [];
        pushToast(error.message || 'Could not load replies.', 'error');
        if (inboxModalOpen()) renderInbox();
      }
    }

    async function loadInboxRequestsData(seq) {
      try {
        var data = await api('/api/friends');
        if (seq !== state.inboxLoadSeq) return;
        state.friends = {
          friends: Array.isArray(data.friends) ? data.friends : [],
          incoming: Array.isArray(data.incoming) ? data.incoming : [],
          outgoing: Array.isArray(data.outgoing) ? data.outgoing : [],
        };
        state.friends.friends.forEach(rememberUser);
        state.friends.incoming.forEach(function (item) {
          if (item && item.user) rememberUser(item.user);
        });
        state.friends.outgoing.forEach(function (item) {
          if (item && item.user) rememberUser(item.user);
        });
        state.friendsLoaded = true;
        state.inboxRequests = state.friends.incoming.slice();
        renderChannels();
        if (inboxModalOpen()) renderInbox();
      } catch (error) {
        if (seq !== state.inboxLoadSeq) return;
        state.inboxRequests = [];
        pushToast(error.message || 'Could not load friend requests.', 'error');
        if (inboxModalOpen()) renderInbox();
      }
    }

    function loadInboxData(seq) {
      loadInboxMentionsData(seq);
      loadInboxRepliesData(seq);
      loadInboxRequestsData(seq);
      loadDms().then(function () {
        if (seq === state.inboxLoadSeq && inboxModalOpen()) renderInbox();
      });
    }

    function openInbox() {
      var modal = $('[data-inbox-modal]');
      if (!modal) return;
      state.inboxTab = 'mentions';
      state.inboxMentions = null;
      state.inboxMentionsError = '';
      state.inboxMentionUnread = 0;
      state.inboxReplies = null;
      state.inboxReplyUnread = 0;
      state.inboxRequests = null;
      state.inboxRequestBusy = null;
      state.inboxReturnFocus = document.activeElement;
      var seq = ++state.inboxLoadSeq;
      showInboxAlert('notice', '');
      renderInbox();
      modal.hidden = false;
      var firstTab = $('[data-inbox-tab][aria-pressed="true"]', modal);
      if (firstTab) firstTab.focus();
      loadInboxData(seq);
    }

    function closeInbox() {
      var modal = $('[data-inbox-modal]');
      if (modal) modal.hidden = true;
      state.inboxLoadSeq += 1;
      state.inboxRequestBusy = null;
      var returnFocus = state.inboxReturnFocus;
      state.inboxReturnFocus = null;
      showInboxAlert('notice', '');
      if (returnFocus && document.body && document.body.contains(returnFocus)) {
        try {
          returnFocus.focus();
        } catch (error) {
          /* the original control may be gone */
        }
      }
      renderWelcomeScreen();
    }

    function openInboxChannel(guildId, channelId) {
      if (!channelId) return;
      var guild = null;
      for (var i = 0; i < state.guilds.length; i += 1) {
        if (state.guilds[i].id === guildId) {
          guild = state.guilds[i];
          break;
        }
      }
      if (!guild) {
        pushToast('You are no longer in that server.', 'error');
        return;
      }
      closeInbox();
      state.view = 'guild';
      selectChannel(channelId);
    }

    function markAllInboxRead() {
      var channels = inboxUnreadChannels();
      var dms = inboxUnreadDms();
      channels.forEach(function (row) {
        markRead(row.channelId);
      });
      dms.forEach(function (entry) {
        markDmRead(entry.dm.id);
      });
      var at = Date.now();
      if (state.inboxMentionUnread > 0) {
        state.inboxMentionUnread = 0;
        (state.inboxMentions || []).forEach(function (row) {
          if (!row.readAt) row.readAt = at;
        });
      }
      if (state.inboxReplyUnread > 0) {
        state.inboxReplyUnread = 0;
        (state.inboxReplies || []).forEach(function (row) {
          if (!row.readAt) row.readAt = at;
        });
      }
      api('/api/mentions/read', { method: 'POST', body: {} }).catch(function () {});
      api('/api/replies/read', { method: 'POST', body: {} }).catch(function () {});
      if (inboxModalOpen()) renderInbox();
      pushToast('Inbox marked as read.', 'success');
    }

    function answerInboxRequest(userId, accept) {
      if (!userId || state.inboxRequestBusy) return;
      var request = null;
      (state.inboxRequests || []).forEach(function (row) {
        if (row && row.user && row.user.id === userId) request = row;
      });
      var user =
        request && request.user
          ? request.user
          : state.usersById[userId] || { id: userId, displayName: 'that person' };
      state.inboxRequestBusy = userId;
      if (inboxModalOpen()) renderInbox();
      api(accept ? '/api/friends/accept' : '/api/friends/decline', {
        method: 'POST',
        body: { userId: userId },
      })
        .then(function () {
          state.inboxRequestBusy = null;
          state.inboxRequests = (state.inboxRequests || []).filter(function (row) {
            return !(row && row.user && row.user.id === userId);
          });
          if (state.friends && Array.isArray(state.friends.incoming)) {
            state.friends.incoming = state.friends.incoming.filter(function (row) {
              return !(row && row.user && row.user.id === userId);
            });
          }
          if (accept) {
            if (!state.friends) state.friends = { friends: [], incoming: [], outgoing: [] };
            if (!Array.isArray(state.friends.friends)) state.friends.friends = [];
            if (
              !state.friends.friends.some(function (person) {
                return person && person.id === userId;
              })
            ) {
              state.friends.friends.push(user);
            }
            pushToast('You and ' + memberLabel(user) + ' are friends.', 'success');
          } else {
            pushToast('Friend request declined.', 'info');
          }
          renderChannels();
          if (inboxModalOpen()) renderInbox();
        })
        .catch(function (error) {
          state.inboxRequestBusy = null;
          if (error && error.status === 401) {
            window.location.href = '/login';
            return;
          }
          pushToast((error && error.message) || 'Could not answer that request.', 'error');
          if (inboxModalOpen()) renderInbox();
        });
    }

    function trapModalFocus(event, modal) {
      var focusable = $all(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]',
        modal,
      ).filter(function (node) {
        return !node.hidden && node.offsetParent !== null;
      });
      if (!focusable.length) return;
      var firstFocus = focusable[0];
      var lastFocus = focusable[focusable.length - 1];
      if (
        event.shiftKey &&
        (document.activeElement === firstFocus || !modal.contains(document.activeElement))
      ) {
        event.preventDefault();
        lastFocus.focus();
      } else if (
        !event.shiftKey &&
        (document.activeElement === lastFocus || !modal.contains(document.activeElement))
      ) {
        event.preventDefault();
        firstFocus.focus();
      }
    }

    function listForwardDestinations(query) {
      var text = query === undefined ? state.forwardSearch : query;
      var needle = String(text || '').trim().toLowerCase();
      var out = [];
      state.guilds.forEach(function (guild) {
        var guildName = guild.name || 'Server';
        (guild.channels || []).forEach(function (channel) {
          if (!channel || channel.type !== 'text' || !channel.id) return;
          var destination = {
            guildName: guildName,
            channelId: channel.id,
            channelName: channel.name || 'unnamed',
          };
          if (
            needle &&
            destination.channelName.toLowerCase().indexOf(needle) === -1 &&
            destination.guildName.toLowerCase().indexOf(needle) === -1
          ) {
            return;
          }
          out.push(destination);
        });
      });
      return out;
    }

    function showForwardAlert(kind, message) {
      var box = $('[data-forward-alert]');
      if (!box) return;
      box.className = 'auth-alert ' + kind;
      box.textContent = message || '';
      box.hidden = !message;
    }

    function renderForwardList() {
      var list = $('[data-forward-list]');
      if (!list) return;
      list.textContent = '';
      var destinations = listForwardDestinations();
      if (!destinations.length) {
        list.appendChild(el('div', 'forward-empty', 'No text channels match that search.'));
        return;
      }
      destinations.forEach(function (entry) {
        var button = el('button', 'forward-destination');
        button.type = 'button';
        button.setAttribute('data-forward-channel', entry.channelId);
        button.title = 'Forward to #' + entry.channelName + ' in ' + entry.guildName;
        button.disabled = Boolean(state.forwarding);
        button.appendChild(el('span', 'forward-destination-name', '# ' + entry.channelName));
        button.appendChild(el('span', 'forward-destination-guild', entry.guildName));
        if (state.forwarding === entry.channelId) {
          button.appendChild(el('span', 'forward-busy', 'Sending…'));
        }
        list.appendChild(button);
      });
    }

    function reportReasonLabel(value) {
      var labels = {
        spam: 'Spam or advertising',
        harassment: 'Harassment or bullying',
        hate: 'Hate speech',
        sexual: 'Sexual content',
        violence: 'Violence or threats',
        scam: 'Scam or phishing',
        other: 'Something else',
      };
      return labels[value] || value || 'Report';
    }

    async function loadMyReports() {
      state.myReportsError = '';
      try {
        var data = await api('/api/reports/mine');
        state.myReports = data && typeof data === 'object' ? data : { reports: [] };
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        state.myReportsError = error.message || 'Could not load your reports.';
      }
      renderMyReports();
    }

    function renderMyReports() {
      var box = $('[data-settings-reports]');
      if (!box) return;
      box.textContent = '';
      if (state.myReportsError) {
        box.appendChild(el('p', 'settings-help', state.myReportsError));
        return;
      }
      if (!state.myReports) {
        box.appendChild(el('p', 'settings-help', 'Loading reports…'));
        return;
      }
      var reports = Array.isArray(state.myReports.reports) ? state.myReports.reports : [];
      if (!reports.length) {
        box.appendChild(el('p', 'settings-help', 'You have not sent any reports.'));
        return;
      }
      reports.forEach(function (report) {
        var row = el('div', 'settings-blocked-row');
        var info = el('div', 'settings-blocked-info');
        info.appendChild(el('div', 'settings-device-name', reportReasonLabel(report.reason)));
        info.appendChild(
          el(
            'div',
            'settings-device-meta',
            'Status: ' + (report.status === 'handled' ? 'Handled' : 'Received') + (formatTime(report.createdAt) ? ' · ' + formatTime(report.createdAt) : ''),
          ),
        );
        row.appendChild(info);
        box.appendChild(row);
      });
    }

    function showChannelSettingsAlert(kind, message) {
      var box = $('[data-channel-settings-alert]');
      if (!box) return;
      box.className = 'auth-alert ' + kind;
      box.textContent = message || '';
      box.hidden = !message;
    }

    function openChannelSettings() {
      var modal = $('[data-channel-settings-modal]');
      var guild = activeGuild();
      var channel = activeChannel();
      if (!modal || !guild || !channel || state.view !== 'guild') return;
      if (channel.type !== 'text' || !memberHasPermission(guild, 'manageChannels')) return;
      state.channelSettingsRequest += 1;
      state.channelSettingsChannelId = channel.id;
      state.channelSettingsReturnFocus = document.activeElement;
      state.channelSettingsBusy = false;
      var title = $('[data-channel-settings-title]', modal);
      if (title) title.textContent = '#' + (channel.name || 'channel');
      var select = $('[data-channel-settings-slowmode]', modal);
      if (select) {
        select.value = '0';
        select.disabled = true;
      }
      var submit = $('[data-channel-settings-save]', modal);
      if (submit) {
        submit.disabled = true;
        submit.textContent = 'Save';
      }
      showChannelSettingsAlert('notice', '');
      modal.hidden = false;
      var closeButton = $('[data-close-channel-settings]', modal);
      if (closeButton) closeButton.focus();
      loadChannelSettings(channel.id, state.channelSettingsRequest);
    }

    async function loadChannelSettings(channelId, request) {
      try {
        var data = await api('/api/channels/' + encodeURIComponent(channelId) + '/slowmode');
        if (state.channelSettingsRequest !== request || state.channelSettingsChannelId !== channelId) {
          return;
        }
        var modal = $('[data-channel-settings-modal]');
        if (!modal || modal.hidden) return;
        var slow = Number((data && data.slowmodeSeconds) || 0);
        var select = $('[data-channel-settings-slowmode]', modal);
        var closeButton = $('[data-close-channel-settings]', modal);
        if (select) {
          select.value = [0, 5, 10, 30, 60].indexOf(slow) !== -1 ? String(slow) : '0';
          select.disabled = false;
        }
        var submit = $('[data-channel-settings-save]', modal);
        if (submit) submit.disabled = false;
        if (
          select &&
          (!modal.contains(document.activeElement) || document.activeElement === closeButton)
        ) {
          select.focus();
        }
      } catch (error) {
        if (state.channelSettingsRequest !== request || state.channelSettingsChannelId !== channelId) {
          return;
        }
        var failed = $('[data-channel-settings-modal]');
        if (!failed || failed.hidden) return;
        showChannelSettingsAlert('error', error.message || 'Could not load slow mode.');
      }
    }

    function closeChannelSettings() {
      if (state.channelSettingsBusy) return;
      var modal = $('[data-channel-settings-modal]');
      if (!modal || modal.hidden) return;
      modal.hidden = true;
      state.channelSettingsRequest += 1;
      state.channelSettingsChannelId = null;
      var target = state.channelSettingsReturnFocus;
      state.channelSettingsReturnFocus = null;
      if (target && target.isConnected && typeof target.focus === 'function') {
        target.focus();
      }
    }

    async function saveChannelSettings() {
      var modal = $('[data-channel-settings-modal]');
      if (!modal || modal.hidden || state.channelSettingsBusy) return;
      var channelId = state.channelSettingsChannelId;
      if (!channelId) return;
      var guild = activeGuild();
      if (!guild || !memberHasPermission(guild, 'manageChannels')) return;
      var select = $('[data-channel-settings-slowmode]', modal);
      var submit = $('[data-channel-settings-save]', modal);
      var seconds = select ? Number(select.value) : 0;
      if ([0, 5, 10, 30, 60].indexOf(seconds) === -1) {
        showChannelSettingsAlert('error', 'Pick 0, 5, 10, 30 or 60 seconds.');
        return;
      }
      state.channelSettingsBusy = true;
      if (select) select.disabled = true;
      if (submit) {
        submit.disabled = true;
        submit.textContent = 'Saving…';
      }
      showChannelSettingsAlert('notice', '');
      try {
        await api('/api/channels/' + encodeURIComponent(channelId) + '/slowmode', {
          method: 'PATCH',
          body: { seconds: seconds },
        });
        state.channelSettingsBusy = false;
        pushToast(
          seconds === 0 ? 'Slow mode is off.' : 'Slow mode: one message per ' + seconds + ' s.',
          'info',
        );
        closeChannelSettings();
      } catch (error) {
        state.channelSettingsBusy = false;
        if (select) select.disabled = false;
        if (submit) {
          submit.disabled = false;
          submit.textContent = 'Save';
        }
        showChannelSettingsAlert('error', error.message || 'Could not save slow mode.');
      }
    }

    function closeImageViewer() {
      var viewer = $('[data-image-viewer]');
      if (!viewer) return;
      viewer.remove();
      var returnFocus = state.imageViewerReturnFocus;
      state.imageViewerReturnFocus = null;
      if (returnFocus && document.body && document.body.contains(returnFocus)) {
        try {
          returnFocus.focus();
        } catch (error) {
          /* the original control may be gone */
        }
      }
    }

    function openImageViewer(url, name) {
      var safe = safeUrl(url);
      if (!safe || safe === '#') return;
      closeImageViewer();
      state.imageViewerReturnFocus = document.activeElement;
      var overlay = el('div', 'image-viewer-overlay');
      overlay.setAttribute('data-image-viewer', '');
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', name || 'Picture');
      var close = el('button', 'image-viewer-close', '✕');
      close.type = 'button';
      close.title = 'Close the picture';
      close.setAttribute('aria-label', 'Close the picture');
      close.setAttribute('data-close-image-viewer', '');
      var image = document.createElement('img');
      image.src = safe;
      image.alt = name || 'Picture';
      overlay.appendChild(close);
      overlay.appendChild(image);
      overlay.addEventListener('click', function (event) {
        if (event.target === overlay) closeImageViewer();
      });
      document.body.appendChild(overlay);
      close.focus();
    }

    function openReportModal(target) {
      var modal = $('[data-report-modal]');
      if (!modal || !target) return;
      state.reportTarget = target;
      state.reportBusy = false;
      state.reportReturnFocus = document.activeElement;
      var label = $('[data-report-label]', modal);
      if (label) {
        label.textContent = 'Tell the operator what is wrong with ' + (target.label || 'this') + '. This is private.';
      }
      var select = $('[data-report-reason]', modal);
      if (select) select.value = 'spam';
      var note = $('[data-report-note]', modal);
      if (note) note.value = '';
      var submit = $('[data-report-submit]', modal);
      if (submit) {
        submit.disabled = false;
        submit.textContent = 'Send report';
      }
      var alert = $('[data-report-alert]', modal);
      if (alert) {
        alert.hidden = true;
        alert.textContent = '';
      }
      modal.hidden = false;
      if (select) select.focus();
    }

    function closeReportModal() {
      if (state.reportBusy) return;
      var modal = $('[data-report-modal]');
      if (modal) modal.hidden = true;
      state.reportTarget = null;
      var returnFocus = state.reportReturnFocus;
      state.reportReturnFocus = null;
      if (returnFocus && document.body && document.body.contains(returnFocus)) {
        try {
          returnFocus.focus();
        } catch (error) {
          /* the original control may be gone */
        }
      }
      renderWelcomeScreen();
    }

    async function submitReport(event) {
      if (event) event.preventDefault();
      if (state.reportBusy || !state.reportTarget) return;
      var modal = $('[data-report-modal]');
      if (!modal) return;
      var reasonSelect = $('[data-report-reason]', modal);
      var noteInput = $('[data-report-note]', modal);
      var submit = $('[data-report-submit]', modal);
      var alert = $('[data-report-alert]', modal);
      var target = state.reportTarget;
      var body = {
        reason: (reasonSelect && reasonSelect.value) || 'spam',
        note: ((noteInput && noteInput.value) || '').trim() || undefined,
      };
      if (target.userId) body.userId = target.userId;
      if (target.messageId) body.messageId = target.messageId;
      if (target.dmMessageId) body.dmMessageId = target.dmMessageId;
      if (target.dmId) body.dmId = target.dmId;
      state.reportBusy = true;
      if (submit) {
        submit.disabled = true;
        submit.textContent = 'Sending…';
      }
      if (alert) {
        alert.hidden = true;
        alert.textContent = '';
      }
      try {
        await api('/api/reports', { method: 'POST', body: body });
        state.reportBusy = false;
        closeReportModal();
        pushToast('Report sent. The operator will see it.', 'success');
        loadMyReports();
      } catch (error) {
        state.reportBusy = false;
        if (submit) {
          submit.disabled = false;
          submit.textContent = 'Send report';
        }
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        if (alert) {
          alert.textContent = error.message || 'Could not send the report.';
          alert.hidden = false;
        }
      }
    }

    function openForwardModal(messageId) {
      var modal = $('[data-forward-modal]');
      if (!modal || !messageId) return;
      state.forwardMessageId = messageId;
      state.forwardSearch = '';
      state.forwarding = null;
      state.forwardReturnFocus = document.activeElement;
      var search = $('[data-forward-search]', modal);
      if (search) search.value = '';
      showForwardAlert('notice', '');
      renderForwardList();
      modal.hidden = false;
      if (search) search.focus();
    }

    function closeForwardModal() {
      if (state.forwarding) return;
      var modal = $('[data-forward-modal]');
      if (modal) modal.hidden = true;
      state.forwardMessageId = null;
      state.forwardSearch = '';
      var returnFocus = state.forwardReturnFocus;
      state.forwardReturnFocus = null;
      showForwardAlert('notice', '');
      if (returnFocus && document.body && document.body.contains(returnFocus)) {
        try {
          returnFocus.focus();
        } catch (error) {
          /* the original control may be gone */
        }
      }
      renderWelcomeScreen();
    }

    async function forwardMessageTo(channelId) {
      if (!state.forwardMessageId || state.forwarding || !channelId) return;
      var messageId = state.forwardMessageId;
      var targetName = 'channel';
      var destinations = listForwardDestinations('');
      for (var i = 0; i < destinations.length; i += 1) {
        if (destinations[i].channelId === channelId) {
          targetName = destinations[i].channelName;
          break;
        }
      }
      state.forwarding = channelId;
      showForwardAlert('notice', '');
      renderForwardList();
      try {
        var result = await api('/api/messages/' + encodeURIComponent(messageId) + '/forward', {
          method: 'POST',
          body: { channelId: channelId },
        });
        if (!result || !result.message) throw new Error('Could not forward that message.');
        upsertMessage(result.message, true);
        state.forwarding = null;
        closeForwardModal();
        pushToast('Forwarded to #' + targetName + '.', 'success');
      } catch (error) {
        state.forwarding = null;
        renderForwardList();
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        showForwardAlert('error', error.message || 'Could not forward that message.');
      }
    }

    function extractInviteCode(value) {
      var text = String(value || '').trim();
      if (!text) return '';
      if (/^[0-9a-fA-F]{16}$/.test(text)) return text.toLowerCase();
      var match = text.match(/\/(?:invite|i)\/([0-9a-fA-F]{16})(?:[\/?#]|$)/);
      if (match) return match[1].toLowerCase();
      match = text.match(/(?:^|[?&])(?:invite|code)=([0-9a-fA-F]{16})(?:[&#]|$)/);
      if (match) return match[1].toLowerCase();
      match = text.match(/([0-9a-fA-F]{16})/);
      return match ? match[1].toLowerCase() : '';
    }

    function adoptGuild(guild) {
      if (!guild || !guild.id) return;
      var index = -1;
      for (var i = 0; i < state.guilds.length; i += 1) {
        if (state.guilds[i].id === guild.id) {
          index = i;
          break;
        }
      }
      var existing = index >= 0 ? state.guilds[index] : null;
      if (existing) {
        Object.keys(guild).forEach(function (key) {
          existing[key] = guild[key];
        });
      } else {
        state.guilds.push(guild);
      }
      (guild.members || []).forEach(function (member) {
        if (member && member.id) {
          state.membersById[member.id] = member;
          rememberUser(member);
        }
      });
    }

    function guildInviteLink(code) {
      return window.location.origin + '/invite/' + encodeURIComponent(code);
    }

    function copyGuildInviteLink() {
      var link = $('[data-guild-invite-link]');
      if (!link || !link.value) return;
      var value = link.value;
      function copied() {
        pushToast('Invite link copied.', 'success');
      }
      function fallback() {
        link.focus();
        link.select();
        try {
          if (document.execCommand && document.execCommand('copy')) copied();
          else showGuildAlert('notice', 'Select the link and copy it.');
        } catch (error) {
          showGuildAlert('notice', 'Select the link and copy it.');
        }
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(copied, fallback);
      } else {
        fallback();
      }
    }

    function wireGuildModal() {
      var modal = $('[data-guild-modal]');
      if (!modal) return;
      var createForm = $('[data-guild-create]', modal);
      if (createForm) {
        createForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          var nameInput = $('input[name="name"]', createForm);
          var name = String(nameInput ? nameInput.value : '').trim();
          if (!name) {
            showGuildAlert('error', 'Give the server a name.');
            return;
          }
          var submit = $('button[type="submit"]', createForm);
          if (submit) submit.disabled = true;
          try {
            var result = await api('/api/guilds', { method: 'POST', body: { name: name } });
            if (!result || !result.guild) throw new Error('Server creation failed.');
            adoptGuild(result.guild);
            state.view = 'guild';
            closeGuildModal();
            selectGuild(result.guild.id);
            pushToast('Server created.', 'success');
          } catch (error) {
            showGuildAlert('error', error.message || 'Could not create the server.');
          } finally {
            if (submit) submit.disabled = false;
          }
        });
      }
      var joinForm = $('[data-guild-join]', modal);
      if (joinForm) {
        joinForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          var codeInput = $('input[name="invite"]', joinForm);
          var code = extractInviteCode(codeInput ? codeInput.value : '');
          if (!code) {
            showGuildAlert('error', 'Enter an invite code or link.');
            return;
          }
          var submit = $('button[type="submit"]', joinForm);
          if (submit) submit.disabled = true;
          try {
            var result = await api('/api/invites/' + encodeURIComponent(code), {
              method: 'POST',
              body: {},
            });
            if (!result || !result.guild) throw new Error('Could not join the server.');
            adoptGuild(result.guild);
            state.view = 'guild';
            closeGuildModal();
            selectGuild(result.guild.id);
            pushToast('Joined the server.', 'success');
          } catch (error) {
            showGuildAlert('error', error.message || 'Could not join the server.');
          } finally {
            if (submit) submit.disabled = false;
          }
        });
      }
      var renameForm = $('[data-guild-rename]', modal);
      if (renameForm) {
        renameForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          var guild = activeGuild();
          if (!guild) {
            showGuildAlert('error', 'Pick a server first.');
            return;
          }
          var nameInput = $('input[name="name"]', renameForm);
          var name = String(nameInput ? nameInput.value : '').trim();
          if (!name) {
            showGuildAlert('error', 'Give the server a name.');
            return;
          }
          var submit = $('button[type="submit"]', renameForm);
          if (submit) submit.disabled = true;
          try {
            var result = await api('/api/guilds/' + encodeURIComponent(guild.id), {
              method: 'PATCH',
              body: { name: name },
            });
            if (result && result.guild) adoptGuild(result.guild);
            else guild.name = name;
            renderGuildRail();
            renderChannels();
            renderChatHeader();
            showGuildAlert('notice', 'Server name saved.');
          } catch (error) {
            showGuildAlert('error', error.message || 'Could not rename the server.');
          } finally {
            if (submit) submit.disabled = false;
          }
        });
      }
      var channelForm = $('[data-guild-channel-create]', modal);
      if (channelForm) {
        channelForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          var guild = activeGuild();
          if (!guild) {
            showGuildAlert('error', 'Pick a server first.');
            return;
          }
          var nameInput = $('input[name="name"]', channelForm);
          var typeInput = $('select[name="type"]', channelForm);
          var name = String(nameInput ? nameInput.value : '').trim();
          var type = typeInput ? typeInput.value : 'text';
          if (!name) {
            showGuildAlert('error', 'Give the channel a name.');
            return;
          }
          var submit = $('button[type="submit"]', channelForm);
          if (submit) submit.disabled = true;
          try {
            var result = await api('/api/guilds/' + encodeURIComponent(guild.id) + '/channels', {
              method: 'POST',
              body: { name: name, type: type },
            });
            if (!result || !result.channel) throw new Error('Channel creation failed.');
            if (!Array.isArray(guild.channels)) guild.channels = [];
            guild.channels.push(result.channel);
            closeGuildModal();
            state.view = 'guild';
            selectChannel(result.channel.id);
            pushToast('Channel created.', 'success');
          } catch (error) {
            showGuildAlert('error', error.message || 'Could not create the channel.');
          } finally {
            if (submit) submit.disabled = false;
          }
        });
      }
      var shareButton = $('[data-guild-share-invite]', modal);
      if (shareButton) {
        shareButton.addEventListener('click', async function () {
          var guild = activeGuild();
          if (!guild) {
            showGuildAlert('error', 'Pick a server first.');
            return;
          }
          shareButton.disabled = true;
          try {
            var result = await api('/api/guilds/' + encodeURIComponent(guild.id) + '/invite', {
              method: 'POST',
              body: {},
            });
            var code = result && result.code ? String(result.code) : '';
            if (!code) throw new Error('The server did not return an invite code.');
            var link = $('[data-guild-invite-link]', modal);
            if (link) link.value = guildInviteLink(code);
            var box = $('[data-guild-invite-result]', modal);
            if (box) box.hidden = false;
            showGuildAlert('notice', '');
          } catch (error) {
            showGuildAlert('error', error.message || 'Could not create an invite link.');
          } finally {
            shareButton.disabled = false;
          }
        });
      }
      var copyButton = $('[data-copy-invite-link]', modal);
      if (copyButton) {
        copyButton.addEventListener('click', function () {
          copyGuildInviteLink();
        });
      }
      var leaveButton = $('[data-guild-leave]', modal);
      if (leaveButton) {
        leaveButton.addEventListener('click', async function () {
          var guild = activeGuild();
          if (!guild) return;
          if (!window.confirm('Leave ' + (guild.name || 'this server') + '?')) return;
          leaveButton.disabled = true;
          try {
            await api('/api/guilds/' + encodeURIComponent(guild.id) + '/leave', {
              method: 'POST',
              body: {},
            });
            state.guilds = state.guilds.filter(function (entry) {
              return entry.id !== guild.id;
            });
            state.activeGuildId = null;
            state.activeChannelId = null;
            state.messages = [];
            state.sidePanel = null;
            closeGuildModal();
            state.view = 'guild';
            if (state.guilds.length) selectGuild(state.guilds[0].id);
            else {
              history.replaceState(null, '', '/app');
              renderAll();
            }
            pushToast('Left the server.', 'success');
          } catch (error) {
            showGuildAlert('error', error.message || 'Could not leave the server.');
          } finally {
            leaveButton.disabled = false;
          }
        });
      }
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
      $all('[data-settings-tab]', modal).forEach(function (button) {
        button.addEventListener('click', function () {
          selectSettingsTab(button.getAttribute('data-settings-tab'));
        });
      });

      var profileForm = $('[data-settings-profile]', modal);
      if (profileForm) {
        var accentInput = profileForm.elements.accent;
        var accentPicker = $('[data-settings-accent-picker]', modal);
        if (accentInput && accentPicker) {
          accentPicker.addEventListener('input', function () {
            accentInput.value = accentPicker.value;
          });
          accentInput.addEventListener('input', function () {
            if (/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(accentInput.value.trim())) {
              accentPicker.value = sixDigitHex(accentInput.value);
            }
          });
        }
        var profileSubmit = $('[data-settings-profile-submit]', modal);
        profileForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (profileSubmit && profileSubmit.disabled) return;
          var values = {};
          Array.prototype.forEach.call(profileForm.elements, function (field) {
            if (field.name) values[field.name] = field.value;
          });
          if (profileSubmit) {
            profileSubmit.disabled = true;
            profileSubmit.textContent = 'Saving…';
          }
          showSettingsAlert('notice', '');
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
              mergeAccountUser(result.user);
              if (accentPicker) accentPicker.value = sixDigitHex(result.user.accent || result.user.avatarColor || '#8b7cf6');
              renderAll();
              renderSettingsPictures();
            }
            showSettingsAlert('notice', 'Profile saved.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not save the profile.');
          } finally {
            if (profileSubmit) {
              profileSubmit.disabled = false;
              profileSubmit.textContent = 'Save profile';
            }
          }
        });
      }

      async function saveAccountPicture(kind, file) {
        if (state.settingsPictureBusy) return;
        state.settingsPictureBusy = true;
        var uploadButton = $('[data-settings-profile-upload="' + kind + '"]', modal);
        var removeButton = $('[data-settings-profile-remove="' + kind + '"]', modal);
        var input = $('[data-settings-profile-file="' + kind + '"]', modal);
        if (uploadButton) uploadButton.disabled = true;
        if (removeButton) removeButton.disabled = true;
        showSettingsAlert('notice', file ? 'Uploading picture…' : 'Removing picture…');
        try {
          var media = file
            ? await uploadServerMedia(
                await prepareServerPicture(file, kind === 'avatar' ? 'icon' : 'server-banner'),
                kind,
              )
            : null;
          var body = {};
          body[kind === 'avatar' ? 'avatarMediaId' : 'bannerMediaId'] = media ? media.id : null;
          var result = await api('/api/me', { method: 'PATCH', body: body });
          if (result && result.user) mergeAccountUser(result.user);
          showSettingsAlert(
            'notice',
            (kind === 'avatar' ? 'Profile picture ' : 'Banner ') + (file ? 'updated.' : 'removed.'),
          );
        } catch (error) {
          showSettingsAlert('error', error.message || 'Could not update the picture.');
        } finally {
          state.settingsPictureBusy = false;
          if (uploadButton) uploadButton.disabled = false;
          if (removeButton) removeButton.disabled = false;
          if (input) input.value = '';
          renderSettingsPictures();
        }
      }
      ['avatar', 'banner'].forEach(function (kind) {
        var uploadButton = $('[data-settings-profile-upload="' + kind + '"]', modal);
        var removeButton = $('[data-settings-profile-remove="' + kind + '"]', modal);
        var input = $('[data-settings-profile-file="' + kind + '"]', modal);
        if (uploadButton && input) {
          uploadButton.addEventListener('click', function () {
            if (!state.settingsPictureBusy) input.click();
          });
          input.addEventListener('change', function () {
            if (input.files && input.files[0]) saveAccountPicture(kind, input.files[0]);
          });
        }
        if (removeButton) {
          removeButton.addEventListener('click', function () {
            saveAccountPicture(kind, null);
          });
        }
      });

      var emailForm = $('[data-settings-email-form]', modal);
      if (emailForm) {
        var emailSubmit = $('[data-settings-email-submit]', modal);
        emailForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (!emailForm.reportValidity()) return;
          if (state.user && state.user.twoFactorEnabled) {
            var authInput = $('[data-settings-email-auth-code]', modal);
            if (!authInput || !authInput.value.trim()) {
              showSettingsAlert('error', 'Type your authenticator code.');
              return;
            }
          }
          if (emailSubmit && emailSubmit.disabled) return;
          if (emailSubmit) {
            emailSubmit.disabled = true;
            emailSubmit.textContent = 'Sending…';
          }
          showSettingsAlert('notice', '');
          try {
            var authInputValue = $('[data-settings-email-auth-code]', modal);
            var body = {
              email: emailForm.elements.email.value.trim(),
              password: emailForm.elements.password.value,
            };
            if (authInputValue && authInputValue.value.trim()) body.code = authInputValue.value.trim();
            var result = await api('/api/me/email', { method: 'POST', body: body });
            var pending = (result && result.pendingEmail) || body.email;
            mergeAccountUser({ pendingEmail: pending });
            state.settingsEmailNotice = result && result.debugCode
              ? 'Test code: ' + result.debugCode
              : 'A 6-digit code is on its way to ' + pending + '.';
            emailForm.reset();
            renderSettingsAccount();
            showSettingsAlert('notice', 'Check your email for the 6-digit code.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not start the email change.');
            if (emailSubmit) emailSubmit.disabled = false;
          } finally {
            if (emailSubmit) emailSubmit.textContent = state.user && state.user.email ? 'Change email' : 'Add email';
          }
        });
      }

      var verifyForm = $('[data-settings-email-verify]', modal);
      if (verifyForm) {
        var verifyCode = $('[data-settings-email-verify-code]', modal);
        var verifySubmit = $('[data-settings-email-verify-submit]', modal);
        if (verifyCode) {
          verifyCode.addEventListener('input', function () {
            var clean = String(verifyCode.value || '').replace(/\D/g, '').slice(0, 6);
            if (verifyCode.value !== clean) verifyCode.value = clean;
            if (verifySubmit) verifySubmit.disabled = clean.length !== 6;
          });
        }
        verifyForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          var clean = verifyCode ? String(verifyCode.value || '').replace(/\D/g, '').slice(0, 6) : '';
          if (clean.length !== 6) {
            showSettingsAlert('error', 'Type the 6-digit code.');
            return;
          }
          if (verifySubmit && verifySubmit.disabled) return;
          if (verifySubmit) {
            verifySubmit.disabled = true;
            verifySubmit.textContent = 'Checking…';
          }
          showSettingsAlert('notice', '');
          try {
            var result = await api('/api/me/email/verify', { method: 'POST', body: { code: clean } });
            if (result && result.user) {
              mergeAccountUser(result.user);
            } else {
              mergeAccountUser({
                email: state.user.pendingEmail || state.user.email,
                emailVerified: true,
                pendingEmail: null,
              });
            }
            state.settingsEmailNotice = '';
            verifyForm.reset();
            renderSettingsAccount();
            showSettingsAlert('notice', 'Email saved and verified.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'That code did not work.');
            if (verifySubmit) verifySubmit.disabled = false;
          } finally {
            if (verifySubmit) verifySubmit.textContent = 'Verify email';
          }
        });
      }

      var resendButton = $('[data-settings-email-resend]', modal);
      if (resendButton) {
        resendButton.addEventListener('click', async function () {
          if (resendButton.disabled) return;
          resendButton.disabled = true;
          resendButton.textContent = 'Sending…';
          showSettingsAlert('notice', '');
          try {
            var result = await api('/api/me/email/resend', { method: 'POST', body: {} });
            var pending = (result && result.pendingEmail) || (state.user && state.user.pendingEmail) || 'your new address';
            state.settingsEmailNotice = result && result.debugCode
              ? 'Test code: ' + result.debugCode
              : 'A new code is on its way to ' + pending + '.';
            renderSettingsAccount();
            showSettingsAlert('notice', 'A new code was sent.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not send another code.');
          } finally {
            resendButton.disabled = false;
            resendButton.textContent = 'Send again';
          }
        });
      }

      var cancelEmailButton = $('[data-settings-email-cancel]', modal);
      if (cancelEmailButton) {
        cancelEmailButton.addEventListener('click', async function () {
          if (cancelEmailButton.disabled) return;
          cancelEmailButton.disabled = true;
          cancelEmailButton.textContent = 'Cancelling…';
          try {
            await api('/api/me/email', { method: 'DELETE' });
            mergeAccountUser({ pendingEmail: null });
            state.settingsEmailNotice = '';
            if (verifyForm) verifyForm.reset();
            renderSettingsAccount();
            showSettingsAlert('notice', 'Email change cancelled.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not cancel the change.');
          } finally {
            cancelEmailButton.disabled = false;
            cancelEmailButton.textContent = 'Cancel';
          }
        });
      }

      var passwordForm = $('[data-settings-password]', modal);
      if (passwordForm) {
        var passwordSubmit = $('[data-settings-password-submit]', modal);
        passwordForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (!passwordForm.reportValidity()) return;
          if (passwordSubmit && passwordSubmit.disabled) return;
          var values = {
            currentPassword: passwordForm.elements.currentPassword.value,
            newPassword: passwordForm.elements.newPassword.value,
            code: passwordForm.elements.code ? passwordForm.elements.code.value.trim() : '',
          };
          if (values.newPassword !== passwordForm.elements.confirmPassword.value) {
            showSettingsAlert('error', 'The two new passwords are different.');
            return;
          }
          if (state.user && state.user.twoFactorEnabled && !values.code) {
            showSettingsAlert('error', 'Type your authenticator code.');
            return;
          }
          if (passwordSubmit) {
            passwordSubmit.disabled = true;
            passwordSubmit.textContent = 'Saving…';
          }
          showSettingsAlert('notice', '');
          var body = { currentPassword: values.currentPassword, newPassword: values.newPassword };
          if (values.code) body.code = values.code;
          try {
            await api('/api/me/password', { method: 'POST', body: body });
            passwordForm.reset();
            showSettingsAlert('notice', 'Password changed. Other devices were signed out.');
            loadSettingsSessions(state.settingsRequest);
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not change the password.');
          } finally {
            if (passwordSubmit) {
              passwordSubmit.disabled = false;
              passwordSubmit.textContent = 'Change password';
            }
          }
        });
      }

      var recoveryForm = $('[data-settings-recovery-form]', modal);
      if (recoveryForm) {
        var recoverySubmit = $('[data-settings-recovery-submit]', modal);
        recoveryForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (!recoveryForm.reportValidity()) return;
          if (recoverySubmit && recoverySubmit.disabled) return;
          var codeInput = recoveryForm.elements.code;
          var code = codeInput ? codeInput.value.trim() : '';
          if (state.user && state.user.twoFactorEnabled && !code) {
            showSettingsAlert('error', 'Type your authenticator code.');
            return;
          }
          if (recoverySubmit) {
            recoverySubmit.disabled = true;
            recoverySubmit.textContent = 'Making…';
          }
          showSettingsAlert('notice', '');
          var body = { password: recoveryForm.elements.password.value };
          if (code) body.code = code;
          try {
            var result = await api('/api/me/recovery-codes', { method: 'POST', body: body });
            var codes = result && Array.isArray(result.codes) ? result.codes : [];
            state.settingsRecovery = {
              count: codes.length,
              createdAt: (result && result.createdAt) || Date.now(),
            };
            state.settingsRecoveryError = '';
            state.settingsRecoveryCodes = codes;
            recoveryForm.reset();
            renderSettingsRecovery();
            showSettingsAlert('notice', 'New recovery codes made. Keep them somewhere safe.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not make recovery codes.');
          } finally {
            if (recoverySubmit) {
              recoverySubmit.disabled = false;
              recoverySubmit.textContent = 'Make recovery codes';
            }
          }
        });
      }

      async function revokeSession(id) {
        if (state.settingsDevicesBusy || !id) return;
        state.settingsDevicesBusy = true;
        renderSettingsDevices();
        showSettingsAlert('notice', 'Signing out device…');
        try {
          await api('/api/account/sessions/' + encodeURIComponent(id), { method: 'DELETE' });
          pushToast('Device signed out.', 'success');
          await loadSettingsSessions(state.settingsRequest);
          showSettingsAlert('notice', 'Device signed out.');
        } catch (error) {
          showSettingsAlert('error', error.message || 'Could not sign out that device.');
        } finally {
          state.settingsDevicesBusy = false;
          renderSettingsDevices();
        }
      }

      async function revokeOtherSessions() {
        if (state.settingsDevicesBusy) return;
        if (!window.confirm('Sign out every other device?')) return;
        state.settingsDevicesBusy = true;
        renderSettingsDevices();
        showSettingsAlert('notice', 'Signing out other devices…');
        try {
          var result = await api('/api/account/sessions', { method: 'DELETE' });
          var count = result && Number(result.signedOut || 0);
          pushToast(
            count > 0
              ? 'Signed out ' + count + ' other ' + (count === 1 ? 'device.' : 'devices.')
              : 'No other devices were signed in.',
            'success',
          );
          await loadSettingsSessions(state.settingsRequest);
          showSettingsAlert('notice', count > 0 ? 'Signed out ' + count + ' other ' + (count === 1 ? 'device.' : 'devices.') : 'No other devices were signed in.');
        } catch (error) {
          showSettingsAlert('error', error.message || 'Could not sign out the other devices.');
        } finally {
          state.settingsDevicesBusy = false;
          renderSettingsDevices();
        }
      }

      var devicesBox = $('[data-settings-devices]', modal);
      if (devicesBox) {
        devicesBox.addEventListener('click', function (event) {
          var target = event.target;
          if (!target || !target.closest) return;
          if (target.closest('[data-settings-retry-sessions]')) {
            loadSettingsSessions(state.settingsRequest);
            return;
          }
          var revoke = target.closest('[data-settings-revoke-session]');
          if (revoke) revokeSession(revoke.getAttribute('data-settings-revoke-session'));
        });
      }
      var revokeOthersButton = $('[data-settings-revoke-others]', modal);
      if (revokeOthersButton) revokeOthersButton.addEventListener('click', revokeOtherSessions);

      var appearanceForm = $('[data-settings-appearance]', modal);
      if (appearanceForm) {
        var appearanceSubmit = $('[data-settings-appearance-submit]', modal);
        appearanceForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (state.settingsAppearanceBusy) return;
          var current = settingsAppearance();
          var next = {
            theme: appearanceForm.elements.theme ? appearanceForm.elements.theme.value : 'midnight',
            customUrl: current.customUrl,
            dim: current.dim,
          };
          state.settingsAppearanceBusy = true;
          if (appearanceSubmit) {
            appearanceSubmit.disabled = true;
            appearanceSubmit.textContent = 'Saving…';
          }
          showSettingsAlert('notice', '');
          try {
            await persistAppearance(next, 'Theme saved.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not save the theme.');
          } finally {
            state.settingsAppearanceBusy = false;
            if (appearanceSubmit) {
              appearanceSubmit.disabled = false;
              appearanceSubmit.textContent = 'Save theme';
            }
          }
        });
      }

      var bgUpload = $('[data-settings-background-upload]', modal);
      var bgRemove = $('[data-settings-background-remove]', modal);
      var bgFile = $('[data-settings-background-file]', modal);
      var bgLink = $('[data-settings-background-link]', modal);
      var bgUse = $('[data-settings-background-use]', modal);
      var bgDim = $('[data-settings-background-dim]', modal);
      var bgDimLabel = $('[data-settings-background-dim-label]', modal);
      function setBackgroundBusy(busy) {
        state.settingsBackgroundBusy = busy;
        if (bgUpload) bgUpload.disabled = busy;
        if (bgRemove) bgRemove.disabled = busy;
        if (bgUse) bgUse.disabled = busy;
        if (bgLink) bgLink.disabled = busy;
        if (bgDim) bgDim.disabled = busy;
        if (bgFile) bgFile.disabled = busy;
      }
      if (bgUpload && bgFile) {
        bgUpload.addEventListener('click', function () {
          if (!state.settingsBackgroundBusy) bgFile.click();
        });
        bgFile.addEventListener('change', async function () {
          var file = bgFile.files && bgFile.files[0];
          if (!file || state.settingsBackgroundBusy) return;
          setBackgroundBusy(true);
          showSettingsAlert('notice', 'Uploading background…');
          try {
            var blob = await prepareServerPicture(file, 'background');
            var media = await uploadServerMedia(blob, 'background');
            var patched = await api('/api/me', {
              method: 'PATCH',
              body: { backgroundMediaId: media.id },
            });
            if (patched && patched.user) mergeAccountUser(patched.user);
            var current = settingsAppearance();
            await persistAppearance(
              {
                theme: current.theme,
                customUrl: media.url || '/api/media/' + media.id,
                dim: current.dim,
              },
              'Background saved to your account.',
            );
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not use that picture.');
          } finally {
            setBackgroundBusy(false);
            bgFile.value = '';
            renderSettingsAppearance();
          }
        });
      }
      if (bgRemove) {
        bgRemove.addEventListener('click', async function () {
          if (state.settingsBackgroundBusy) return;
          setBackgroundBusy(true);
          showSettingsAlert('notice', 'Removing background…');
          try {
            var current = settingsAppearance();
            if (current.customUrl.indexOf('/api/media/') === 0 || (state.user && state.user.backgroundUrl)) {
              var patched = await api('/api/me', {
                method: 'PATCH',
                body: { backgroundMediaId: null },
              });
              if (patched && patched.user) mergeAccountUser(patched.user);
            }
            await persistAppearance(
              { theme: current.theme, customUrl: '', dim: current.dim },
              'Background removed.',
            );
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not remove that picture.');
          } finally {
            setBackgroundBusy(false);
            renderSettingsAppearance();
          }
        });
      }
      if (bgUse && bgLink) {
        bgUse.addEventListener('click', async function () {
          if (state.settingsBackgroundBusy) return;
          var clean = safeBackgroundUrl(bgLink.value);
          if (!clean) {
            showSettingsAlert('error', 'Use an https image link, or upload a picture.');
            return;
          }
          setBackgroundBusy(true);
          showSettingsAlert('notice', 'Saving background…');
          try {
            if (state.user && state.user.backgroundUrl) {
              var patched = await api('/api/me', {
                method: 'PATCH',
                body: { backgroundMediaId: null },
              });
              if (patched && patched.user) mergeAccountUser(patched.user);
            }
            var current = settingsAppearance();
            await persistAppearance(
              { theme: current.theme, customUrl: clean, dim: current.dim },
              'Background saved to your account.',
            );
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not use that link.');
          } finally {
            setBackgroundBusy(false);
            renderSettingsAppearance();
          }
        });
      }
      if (bgDim) {
        bgDim.addEventListener('input', function () {
          if (bgDimLabel) bgDimLabel.textContent = Math.max(0, Math.min(80, Number(bgDim.value) || 0)) + '%';
        });
        bgDim.addEventListener('change', async function () {
          if (state.settingsBackgroundBusy) return;
          var value = Math.max(0, Math.min(80, Number(bgDim.value) || 0));
          if (bgDimLabel) bgDimLabel.textContent = value + '%';
          setBackgroundBusy(true);
          var current = settingsAppearance();
          try {
            await persistAppearance(
              { theme: current.theme, customUrl: current.customUrl, dim: value },
              'Background dim saved.',
            );
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not save your appearance.');
          } finally {
            setBackgroundBusy(false);
            renderSettingsAppearance();
          }
        });
      }

      var openTabButton = $all('[data-settings-open-tab]', modal);
      openTabButton.forEach(function (button) {
        button.addEventListener('click', function () {
          selectSettingsTab(button.getAttribute('data-settings-open-tab'));
        });
      });

      var noticesToggle = $('[data-settings-notices-toggle]', modal);
      if (noticesToggle) {
        noticesToggle.addEventListener('click', function () {
          var next = !noticesEnabled();
          try {
            localStorage.setItem('cove.notify', next ? 'on' : 'off');
          } catch (error) {
            /* optional */
          }
          if (next && typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function') {
            Notification.requestPermission().catch(function () {});
          }
          renderSettingsNotifications();
          showSettingsAlert('notice', next ? 'Desktop notices on.' : 'Desktop notices off.');
        });
      }

      var pushToggle = $('[data-settings-push-toggle]', modal);
      if (pushToggle) pushToggle.addEventListener('click', toggleSettingsPush);

      var soundsMaster = $('[data-settings-sounds-master]', modal);
      if (soundsMaster) {
        soundsMaster.addEventListener('change', function () {
          try {
            localStorage.setItem('cove:sounds', soundsMaster.checked ? 'on' : 'off');
          } catch (error) {
            /* optional */
          }
          renderSettingsNotifications();
          showSettingsAlert('notice', soundsMaster.checked ? 'Sounds on.' : 'Sounds off.');
        });
      }
      var soundList = $('[data-settings-sound-list]', modal);
      if (soundList) {
        soundList.addEventListener('change', function (event) {
          var input = event.target && event.target.closest ? event.target.closest('[data-settings-sound]') : null;
          if (!input) return;
          var prefs = settingsSoundPrefs();
          prefs[input.getAttribute('data-settings-sound')] = Boolean(input.checked);
          try {
            localStorage.setItem('cove:sound.preferences', JSON.stringify(prefs));
          } catch (error) {
            /* optional */
          }
        });
        soundList.addEventListener('click', function (event) {
          var play = event.target && event.target.closest ? event.target.closest('[data-settings-sound-play]') : null;
          if (play) playSettingsTone(play.getAttribute('data-settings-sound-play'));
        });
      }

      var billingPlans = $('[data-settings-billing-plans]', modal);
      var billingTerms = $('[data-settings-billing-terms]', modal);
      if (billingTerms) {
        billingTerms.addEventListener('change', renderSettingsBilling);
      }
      if (billingPlans) {
        billingPlans.addEventListener('click', async function (event) {
          var button = event.target && event.target.closest ? event.target.closest('[data-settings-billing-choose]') : null;
          if (!button || button.disabled) return;
          var plan = button.getAttribute('data-settings-billing-choose') || '';
          if (!plan) return;
          if (plan !== 'free' && billingTerms && !billingTerms.checked) {
            showSettingsAlert('error', 'Read and accept the plan terms first.');
            return;
          }
          state.settingsBillingBusy = plan;
          state.settingsBillingNotice = '';
          renderSettingsBilling();
          showSettingsAlert('notice', 'Updating your plan…');
          try {
            if (plan === 'free') {
              var portalResult = await api('/api/billing/portal', { method: 'POST', body: {} });
              if (portalResult && portalResult.url) window.location.assign(portalResult.url);
            } else {
              var result = await api('/api/billing/checkout', {
                method: 'POST',
                body: { plan: plan, acceptTerms: true },
              });
              if (result && result.changed) {
                state.settingsBillingNotice = 'You are now on ' + (result.plan || plan) + '.';
                state.settingsBillingBusy = '';
                await loadSettingsBilling();
                showSettingsAlert('notice', state.settingsBillingNotice);
                return;
              }
              if (!result || !result.url) throw new Error('Stripe did not return a checkout link.');
              window.location.assign(result.url);
              return;
            }
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not change your plan.');
          } finally {
            state.settingsBillingBusy = '';
            renderSettingsBilling();
          }
        });
      }
      var billingPortal = $('[data-settings-billing-portal]', modal);
      if (billingPortal) {
        billingPortal.addEventListener('click', async function () {
          if (state.settingsBillingBusy) return;
          state.settingsBillingBusy = 'portal';
          renderSettingsBilling();
          showSettingsAlert('notice', 'Opening billing…');
          try {
            var result = await api('/api/billing/portal', { method: 'POST', body: {} });
            if (result && result.url) window.location.assign(result.url);
            else throw new Error('Stripe did not return a billing link.');
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not open billing.');
          } finally {
            state.settingsBillingBusy = '';
            renderSettingsBilling();
          }
        });
      }
      var billingRefresh = $('[data-settings-billing-refresh]', modal);
      if (billingRefresh) {
        billingRefresh.addEventListener('click', function () {
          loadSettingsBilling();
        });
      }

      var blockedBox = $('[data-settings-blocked]', modal);
      if (blockedBox) {
        blockedBox.addEventListener('click', async function (event) {
          var button = event.target && event.target.closest ? event.target.closest('[data-settings-unblock]') : null;
          if (!button || button.disabled) return;
          var userId = button.getAttribute('data-settings-unblock') || '';
          if (!userId) return;
          state.settingsBlockedBusy = userId;
          renderSettingsBlocked();
          try {
            await api('/api/blocks/' + encodeURIComponent(userId), { method: 'DELETE' });
            showSettingsAlert('notice', 'Person unblocked.');
            await loadSettingsBlocked();
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not unblock that person.');
          } finally {
            state.settingsBlockedBusy = '';
            renderSettingsBlocked();
          }
        });
      }

      ['mic', 'speaker'].forEach(function (key) {
        var select = $('[data-settings-' + key + ']', modal);
        if (!select) return;
        select.addEventListener('change', function () {
          setSettingsVoicePref(key, select.value || '');
          if (key === 'mic' && state.settingsMic && state.settingsMic.stream) stopSettingsMic();
          if (key === 'speaker') {
            $all('[data-voice-audio]').forEach(function (audio) {
              applyVoiceOutput(audio);
            });
          }
          showSettingsAlert('notice', key === 'mic' ? 'Microphone saved.' : 'Speaker saved.');
        });
      });
      var gateInput = $('[data-settings-voice-gate]', modal);
      if (gateInput) {
        gateInput.addEventListener('change', function () {
          setSettingsVoicePref('gate', gateInput.checked ? 'on' : 'off');
        });
      }
      var suppressionInput = $('[data-settings-voice-suppression]', modal);
      if (suppressionInput) {
        suppressionInput.addEventListener('change', function () {
          setSettingsVoicePref('suppression', suppressionInput.checked ? 'on' : 'off');
          if (state.settingsMic && state.settingsMic.stream) stopSettingsMic();
        });
      }
      var pttInput = $('[data-settings-voice-ptt]', modal);
      if (pttInput) {
        pttInput.addEventListener('change', function () {
          setSettingsVoicePref('ptt', pttInput.checked ? 'on' : 'off');
        });
      }
      var bitrateInput = $('[data-settings-voice-bitrate]', modal);
      if (bitrateInput) {
        bitrateInput.addEventListener('change', function () {
          setSettingsVoicePref('bitrate', bitrateInput.value || '64');
          if (state.voice && state.voice.pcs) {
            Object.keys(state.voice.pcs).forEach(function (peerId) {
              var pc = state.voice.pcs[peerId];
              if (!pc) return;
              pc.getSenders().forEach(function (sender) {
                if (sender && sender.track && sender.track.kind === 'audio') tuneVoiceSender(sender);
              });
            });
          }
          retuneVoiceSfu();
        });
      }
      var micStart = $('[data-settings-mic-start]', modal);
      if (micStart) micStart.addEventListener('click', startSettingsMic);

      var deleteToggle = $('[data-settings-delete-toggle]', modal);
      var deleteForm = $('[data-settings-delete-form]', modal);
      var deleteSubmit = $('[data-settings-delete-submit]', modal);
      var deletePassword = $('[data-settings-delete-password]', modal);
      var deleteCode = $('[data-settings-delete-code]', modal);
      var deleteConfirm = $('[data-settings-delete-confirm]', modal);
      function updateDeleteButton() {
        if (!deleteSubmit) return;
        deleteSubmit.disabled =
          state.settingsDeleteBusy ||
          !deletePassword ||
          !deletePassword.value ||
          !deleteConfirm ||
          deleteConfirm.value !== 'DELETE';
      }
      if (deleteToggle && deleteForm) {
        deleteToggle.addEventListener('click', function () {
          if (state.settingsDeleteBusy) return;
          state.settingsDeleteOpen = !state.settingsDeleteOpen;
          deleteForm.hidden = !state.settingsDeleteOpen;
          deleteToggle.textContent = state.settingsDeleteOpen ? 'Keep my account' : 'Delete account';
          if (!state.settingsDeleteOpen) {
            deleteForm.reset();
            showSettingsAlert('notice', '');
          }
          updateDeleteButton();
        });
      }
      if (deletePassword) deletePassword.addEventListener('input', updateDeleteButton);
      if (deleteConfirm) deleteConfirm.addEventListener('input', updateDeleteButton);
      if (deleteForm) {
        deleteForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          if (state.settingsDeleteBusy) return;
          if (!deletePassword || !deletePassword.value) {
            showSettingsAlert('error', 'Type your password.');
            return;
          }
          if (!deleteConfirm || deleteConfirm.value !== 'DELETE') {
            showSettingsAlert('error', 'Type DELETE to confirm.');
            return;
          }
          state.settingsDeleteBusy = true;
          updateDeleteButton();
          if (deleteSubmit) deleteSubmit.textContent = 'Deleting…';
          showSettingsAlert('notice', 'Deleting your account…');
          try {
            await api('/api/account', {
              method: 'DELETE',
              body: {
                password: deletePassword.value,
                confirm: 'DELETE',
                code: deleteCode ? deleteCode.value : '',
              },
            });
            try {
              window.localStorage.clear();
              window.sessionStorage.clear();
            } catch (storageError) {
              /* storage is optional */
            }
            window.location.href = '/app';
          } catch (error) {
            showSettingsAlert('error', error.message || 'Could not delete the account.');
            state.settingsDeleteBusy = false;
            if (deleteSubmit) deleteSubmit.textContent = 'Delete my account';
            updateDeleteButton();
          }
        });
      }
    }

    function pushToast(message, kind) {
      if (!message) return;
      var stack = $('[data-toast-stack]');
      if (!stack) {
        stack = el('div', 'toast-stack');
        stack.setAttribute('data-toast-stack', '');
        document.body.appendChild(stack);
      }
      var toast = el('div', 'toast' + (kind ? ' ' + kind : ''), message);
      stack.appendChild(toast);
      setTimeout(function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 5200);
    }

    var desktopNoticeSeq = 0;
    var desktopActions = {};
    var desktopClicksBound = false;

    function desktopBridge() {
      var bridge = window.coveDesktop;
      return bridge && typeof bridge.notify === 'function' ? bridge : null;
    }

    function noticesEnabled() {
      try {
        return localStorage.getItem('cove.notify') !== 'off';
      } catch (error) {
        return true;
      }
    }

    function lookingAtPage() {
      return !document.hidden && document.hasFocus();
    }

    function runDesktopAction(id, kind) {
      var key = String(id);
      var action = desktopActions[key];
      if (!action) return;
      delete desktopActions[key];
      window.clearTimeout(action.timer);
      try {
        if (kind !== 'decline') window.focus();
        if (kind === 'accept') {
          var runAccept = action.accept || action.run;
          if (runAccept) runAccept();
        } else if (kind === 'decline') {
          var runDecline = action.decline || action.run;
          if (runDecline) runDecline();
        } else if (action.run) {
          action.run();
        }
      } catch (error) {
        /* the window may be gone */
      }
    }

    function bindDesktopClicks(bridge) {
      if (desktopClicksBound) return;
      if (typeof bridge.onNoticeClick !== 'function' && typeof bridge.onNoticeAction !== 'function') {
        return;
      }
      desktopClicksBound = true;
      try {
        if (typeof bridge.onNoticeClick === 'function') {
          bridge.onNoticeClick(function (id) {
            runDesktopAction(id, 'open');
          });
        }
      } catch (error) {
        /* an older shell has no click channel */
      }
      try {
        if (typeof bridge.onNoticeAction === 'function') {
          bridge.onNoticeAction(function (id, action) {
            runDesktopAction(id, String(action || 'open'));
          });
        }
      } catch (error) {
        /* an older shell has no action channel */
      }
    }

    function desktopNotice(bridge, title, body, onClick, options) {
      if (!bridge || !bridge.notify) return false;
      var id = 'n' + Date.now().toString(36) + '-' + ++desktopNoticeSeq;
      options = options || {};
      if (onClick || options.onAccept || options.onDecline) {
        bindDesktopClicks(bridge);
        var timer = window.setTimeout(function () {
          delete desktopActions[id];
        }, 5 * 60_000);
        desktopActions[id] = {
          run: onClick,
          accept: options.onAccept,
          decline: options.onDecline,
          timer: timer,
        };
      }
      try {
        var payload = {
          id: id,
          title: String(title || '').slice(0, 120),
          body: String(body || '').slice(0, 120),
        };
        if (options && options.kind) payload.kind = options.kind;
        if (options && options.tag) payload.tag = String(options.tag).slice(0, 80);
        var result = bridge.notify(payload);
        if (result === false) return false;
        if (result && typeof result.then === 'function') {
          result
            .then(function (shown) {
              if (!shown) webIncomingNotice(title, body, onClick, options && options.force === true);
            })
            .catch(function () {});
        }
        return true;
      } catch (error) {
        return false;
      }
    }

    function webIncomingNotice(title, body, onClick, force) {
      if (!noticesEnabled() || (!force && lookingAtPage())) return;
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      try {
        var notice = new Notification(title, {
          body: String(body || '').slice(0, 120),
          icon: '/icon-192.png',
          badge: '/icon-192.png',
          tag: 'cove:' + title + ':' + String(body || '').slice(0, 24),
          silent: false,
        });
        notice.onclick = function () {
          try {
            window.focus();
            if (onClick) onClick();
          } catch (error) {
            /* the window may be gone */
          }
          notice.close();
        };
      } catch (error) {
        /* notices are a bonus, never a failure */
      }
    }

    function showIncomingNotice(title, body, onClick, options) {
      options = options || {};
      if (!noticesEnabled() || (!options.force && lookingAtPage())) return;
      var bridge = desktopBridge();
      if (bridge && desktopNotice(bridge, title, body, onClick, options)) return;
      webIncomingNotice(title, body, onClick, options.force === true);
    }

    function dismissCallNotice(dmId) {
      if (!dmId) return;
      var bridge = window.coveDesktop;
      try {
        if (bridge && typeof bridge.dismissCallNotice === 'function') {
          bridge.dismissCallNotice('call:' + dmId);
        }
      } catch (error) {
        /* older shells have no dismiss channel */
      }
    }

    function notifyIncoming(title, body, onClick, options) {
      pushToast(body ? title + ': ' + body : title);
      showIncomingNotice(title, body, onClick, options);
    }

    /* ---------- Message edit and delete ---------- */

    function activeMessageList() {
      if (state.view === 'dms') return state.dmMessages;
      if (state.view === 'guild') return state.messages;
      return [];
    }

    function findActiveMessage(messageId) {
      var list = activeMessageList();
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && list[i].id === messageId) return list[i];
      }
      return null;
    }

    function mergePollState(previousPoll, incomingPoll) {
      if (!incomingPoll || typeof incomingPoll !== 'object') return previousPoll;
      var merged = {};
      Object.keys(incomingPoll).forEach(function (key) {
        merged[key] = incomingPoll[key];
      });
      // A public poll update omits `myVote`, so keep the local choice. An
      // explicit null means this user removed their vote and must clear it.
      if (
        !Object.prototype.hasOwnProperty.call(incomingPoll, 'myVote') &&
        previousPoll &&
        previousPoll.myVote !== undefined &&
        previousPoll.myVote !== null
      ) {
        merged.myVote = previousPoll.myVote;
      }
      return merged;
    }

    function beginEditMessage(messageId) {
      var message = findActiveMessage(messageId);
      if (!message) return;
      state.editingMessage = { id: messageId, content: message.content || '' };
      renderMessages();
      setTimeout(function () {
        var input = $('[data-message-edit-input]');
        if (input) {
          input.focus();
          try {
            input.setSelectionRange(input.value.length, input.value.length);
          } catch (error) {
            /* selection is optional */
          }
        }
      }, 0);
    }

    function cancelEditMessage() {
      state.editingMessage = null;
      renderMessages();
    }

    async function saveEditingMessage() {
      var editing = state.editingMessage;
      if (!editing) return;
      var input = $('[data-message-edit-input]');
      var content = input ? input.value : editing.content;
      if (!String(content || '').trim()) {
        pushToast('Message is empty.', 'error');
        return;
      }
      var path = null;
      if (state.view === 'dms' && state.activeDmId) {
        path =
          '/api/dms/' +
          encodeURIComponent(state.activeDmId) +
          '/messages/' +
          encodeURIComponent(editing.id);
      } else if (state.view === 'guild' && state.activeChannelId) {
        path = '/api/messages/' + encodeURIComponent(editing.id);
      }
      if (!path) return;
      try {
        var result = await api(path, { method: 'PATCH', body: { content: content } });
        state.editingMessage = null;
        var updated = result && result.message;
        if (updated) {
          var list = activeMessageList();
          var matched = null;
          for (var i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].id === editing.id) {
              Object.keys(updated).forEach(function (key) {
                list[i][key] = updated[key];
              });
              matched = list[i];
              break;
            }
          }
          if (state.view === 'dms') {
            var entry = state.activeDmId ? findDmEntry(state.activeDmId) : null;
            if (entry && entry.dm && entry.dm.lastMessage && entry.dm.lastMessage.id === editing.id) {
              entry.dm.lastMessage = matched || updated;
            }
          }
        }
        renderMessages();
        renderChannels();
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        pushToast(error.message || 'Could not edit the message.', 'error');
      }
    }

    async function deleteMessageById(messageId) {
      var message = findActiveMessage(messageId);
      if (!message) return;
      if (!window.confirm('Delete this message?')) return;
      var path = null;
      if (state.view === 'dms' && state.activeDmId) {
        path =
          '/api/dms/' +
          encodeURIComponent(state.activeDmId) +
          '/messages/' +
          encodeURIComponent(messageId);
      } else if (state.view === 'guild' && state.activeChannelId) {
        path = '/api/messages/' + encodeURIComponent(messageId);
      }
      if (!path) return;
      try {
        await api(path, { method: 'DELETE' });
        if (state.view === 'dms') {
          state.dmMessages = state.dmMessages.filter(function (item) {
            return item.id !== messageId;
          });
          cacheActiveDm();
          var entry = state.activeDmId ? findDmEntry(state.activeDmId) : null;
          if (entry && entry.dm && entry.dm.lastMessage && entry.dm.lastMessage.id === messageId) {
            entry.dm.lastMessage = null;
          }
        } else {
          state.messages = state.messages.filter(function (item) {
            return item.id !== messageId;
          });
        }
        state.editingMessage = null;
        renderMessages();
        renderChannels();
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        pushToast(error.message || 'Could not delete the message.', 'error');
      }
    }

    /* ---------- Group DM management ---------- */

    async function findUserByName(rawName) {
      var name = String(rawName || '').trim().replace(/^@/, '');
      if (!name) throw new Error('Type a username.');
      var data = await api('/api/users/search?q=' + encodeURIComponent(name));
      var users = Array.isArray(data.users) ? data.users : [];
      for (var i = 0; i < users.length; i += 1) {
        if (String(users[i].username || '').toLowerCase() === name.toLowerCase()) return users[i];
      }
      if (users.length) return users[0];
      throw new Error('No user named ' + name + ' was found.');
    }

    async function renameGroupDm(dmId) {
      var entry = findDmEntry(dmId);
      if (!entry || !entry.dm) return;
      var current = entry.dm.name || '';
      var next = window.prompt('Group name', current);
      if (next === null) return;
      next = next.trim();
      if (!next) {
        pushToast('Group name cannot be empty.', 'error');
        return;
      }
      try {
        var result = await api('/api/dms/' + encodeURIComponent(dmId), {
          method: 'PATCH',
          body: { name: next },
        });
        rememberDmPayload(result, dmId);
        renderAll();
        pushToast('Group renamed.', 'success');
      } catch (error) {
        pushToast(error.message || 'Could not rename the group.', 'error');
      }
    }

    async function addGroupMember(dmId) {
      var name = window.prompt('Add a friend by username');
      if (name === null) return;
      try {
        var user = await findUserByName(name);
        await api('/api/dms/' + encodeURIComponent(dmId) + '/members', {
          method: 'POST',
          body: { userIds: [user.id] },
        });
        await loadDms();
        if (state.activeDmId === dmId) loadDmMessages(dmId);
        renderAll();
        pushToast(memberLabel(user) + ' was added to the group.', 'success');
      } catch (error) {
        pushToast(error.message || 'Could not add that person.', 'error');
      }
    }

    async function removeGroupMember(userId) {
      var dmId = state.activeDmId;
      if (!dmId || !userId) return;
      var isSelf = state.user && state.user.id === userId;
      var entry = findDmEntry(dmId);
      var label = isSelf ? 'Leave this group?' : 'Remove this person from the group?';
      if (!window.confirm(label)) return;
      try {
        var result = await api(
          '/api/dms/' + encodeURIComponent(dmId) + '/members/' + encodeURIComponent(userId),
          { method: 'DELETE' },
        );
        if (isSelf) {
          state.dms = state.dms.filter(function (item) {
            return !(item.dm && item.dm.id === dmId);
          });
          state.activeDmId = null;
          state.dmMessages = [];
          history.replaceState(null, '', '/app?view=dms');
          renderAll();
          pushToast('You left the group.', 'success');
          return;
        }
        if (result && result.dm && result.dm.id) rememberDmPayload(result, dmId);
        await loadDms();
        if (state.activeDmId === dmId) loadDmMessages(dmId);
        renderAll();
        pushToast('Member removed.', 'success');
      } catch (error) {
        pushToast(error.message || 'Could not remove that person.', 'error');
      }
    }

    async function inviteToGroup(dmId) {
      var name = window.prompt('Invite a friend by username');
      if (name === null) return;
      try {
        var user = await findUserByName(name);
        await api('/api/dms/' + encodeURIComponent(dmId) + '/invites', {
          method: 'POST',
          body: { userId: user.id },
        });
        pushToast('Invitation sent to ' + memberLabel(user) + '.', 'success');
      } catch (error) {
        pushToast(error.message || 'Could not send the invitation.', 'error');
      }
    }

    async function showGroupInviteLink(dmId) {
      try {
        var result = await api('/api/dms/' + encodeURIComponent(dmId) + '/invite-link', {
          method: 'POST',
          body: {},
        });
        var link = (result && result.link) || {};
        var path = link.path || (link.code ? '/dm-invite/' + link.code : '');
        if (!path) throw new Error('The server did not return a link.');
        var url = window.location.origin + path;
        pushToast('Invite link: ' + url, 'success');
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(url).then(
            function () {
              pushToast('Invite link copied.', 'success');
            },
            function () {
              /* clipboard is optional */
            },
          );
        }
      } catch (error) {
        pushToast(error.message || 'Could not create an invite link.', 'error');
      }
    }

    async function loadDmInvites() {
      try {
        var data = await api('/api/dm-invites');
        state.dmInvites = Array.isArray(data.invites) ? data.invites : [];
        renderChannels();
      } catch (error) {
        state.dmInvites = [];
      }
    }

    async function acceptDmInvite(inviteId) {
      if (!inviteId) return;
      try {
        var result = await api('/api/dm-invites/' + encodeURIComponent(inviteId) + '/accept', {
          method: 'POST',
          body: {},
        });
        state.dmInvites = state.dmInvites.filter(function (invite) {
          return invite.id !== inviteId;
        });
        await loadDms();
        var dmId = result && result.dm && result.dm.id;
        if (dmId) {
          if (result.dm) rememberDmPayload(result, dmId);
          openDm(dmId);
        } else {
          renderAll();
        }
      } catch (error) {
        pushToast(error.message || 'Could not join the group.', 'error');
      }
    }

    async function declineDmInvite(inviteId) {
      if (!inviteId) return;
      try {
        await api('/api/dm-invites/' + encodeURIComponent(inviteId) + '/decline', {
          method: 'POST',
          body: {},
        });
        state.dmInvites = state.dmInvites.filter(function (invite) {
          return invite.id !== inviteId;
        });
        renderChannels();
      } catch (error) {
        pushToast(error.message || 'Could not decline the invitation.', 'error');
      }
    }

    /* ---------- Voice rooms and calls ---------- */

    function voicePresenceFor(roomId) {
      if (!roomId) return {};
      if (!state.voicePresence[roomId]) state.voicePresence[roomId] = {};
      return state.voicePresence[roomId];
    }

    function voiceUserFor(userId) {
      if (!userId) return null;
      if (state.usersById[userId]) return state.usersById[userId];
      if (state.membersById[userId]) return state.membersById[userId];
      if (state.user && state.user.id === userId) return state.user;
      return null;
    }

    function voiceKindForRoom(roomId) {
      if (String(roomId).indexOf('dm:') === 0) return 'dm';
      if (String(roomId).indexOf('hangout:') === 0) return 'hangout';
      var found = findChannel(roomId);
      if (found && found.channel && found.channel.type === 'stage') return 'stage';
      return 'voice';
    }

    function soundboardGuildId(roomId) {
      var found = findChannel(roomId);
      return found && found.guild ? found.guild.id : null;
    }

    function soundboardAvailable(roomId) {
      if (!state.voice || state.voice.roomId !== roomId) return false;
      if (state.voice.kind === 'dm' || state.voice.kind === 'hangout') return false;
      var found = findChannel(roomId);
      return !!(found && found.channel && (found.channel.type === 'voice' || found.channel.type === 'stage'));
    }

    async function loadSoundboard(roomId) {
      var guildId = soundboardGuildId(roomId);
      if (!guildId) return;
      state.soundboard.loading = true;
      state.soundboard.error = null;
      renderVoicePanel();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/sounds');
        if (state.voice && state.voice.roomId === roomId) {
          state.soundboard.sounds = Array.isArray(data.sounds) ? data.sounds : [];
        }
      } catch (error) {
        if (error.status === 401) {
          window.location.href = '/login';
          return;
        }
        state.soundboard.sounds = [];
        state.soundboard.error = error.message || 'Could not load sounds.';
      }
      state.soundboard.loading = false;
      if (state.voice && state.voice.roomId === roomId) renderVoicePanel();
    }

    function toggleSoundboard() {
      if (!state.voice) return;
      var roomId = state.voice.roomId;
      if (!soundboardAvailable(roomId)) return;
      if (state.soundboard.open && state.soundboard.roomId === roomId) {
        state.soundboard.open = false;
        renderVoicePanel();
        return;
      }
      state.soundboard.open = true;
      state.soundboard.roomId = roomId;
      state.soundboard.loading = true;
      state.soundboard.sounds = [];
      state.soundboard.error = null;
      renderVoicePanel();
      loadSoundboard(roomId);
    }

    function playSoundboardSound(soundId) {
      if (!soundId || !state.voice) return;
      if (
        !sendSocket({
          type: 'voice:soundboard',
          channelId: state.voice.roomId,
          soundId: soundId,
        })
      ) {
        pushToast('The realtime connection is not ready. Try again in a moment.', 'error');
      }
    }

    function audioContext() {
      if (speakingAudio.ctx) return speakingAudio.ctx;
      try {
        var Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return null;
        speakingAudio.ctx = new Ctor();
        if (speakingAudio.ctx.state === 'suspended' && speakingAudio.ctx.resume) {
          var resumed = speakingAudio.ctx.resume();
          if (resumed && resumed.catch) resumed.catch(function () {});
        }
      } catch (error) {
        speakingAudio.ctx = null;
      }
      return speakingAudio.ctx;
    }

    function refreshSpeakingChips() {
      $all('[data-voice-user]').forEach(function (chip) {
        var userId = chip.getAttribute('data-voice-user');
        var on = !!(state.speaking && state.speaking[userId]);
        chip.classList.toggle('speaking', on);
        var dot = chip.querySelector('.v-speaking-dot');
        if (dot) dot.hidden = !on;
      });
    }

    function detachVoiceAnalyser(key) {
      if (!key) return;
      var source = speakingAudio.sources[key];
      if (source) {
        try {
          source.disconnect();
        } catch (error) {
          /* ignore */
        }
        delete speakingAudio.sources[key];
      }
      var analyser = speakingAudio.analysers[key];
      if (analyser) {
        try {
          analyser.disconnect();
        } catch (error) {
          /* ignore */
        }
        delete speakingAudio.analysers[key];
      }
      if (state.speaking && state.speaking[key]) delete state.speaking[key];
      refreshSpeakingChips();
    }

    function syncVoiceAudioPlayer(peerId, stream, deafened) {
      if (!peerId || !stream) return;
      var audio = voiceAudioPlayers[peerId];
      if (!audio) {
        audio = document.createElement('audio');
        audio.autoplay = true;
        audio.setAttribute('playsinline', 'true');
        audio.setAttribute('data-voice-audio', peerId);
        audio.style.display = 'none';
        if (!voiceAudioHost) {
          voiceAudioHost = document.createElement('div');
          voiceAudioHost.hidden = true;
          voiceAudioHost.setAttribute('aria-hidden', 'true');
          document.body.appendChild(voiceAudioHost);
        }
        voiceAudioHost.appendChild(audio);
        voiceAudioPlayers[peerId] = audio;
      }
      audio.muted = !!deafened;
      if (audio.srcObject !== stream) {
        audio.srcObject = stream;
        applyVoiceOutput(audio);
        try {
          var played = audio.play();
          if (played && played.catch) played.catch(function () {});
        } catch (error) {
          /* the browser will start it on the next click */
        }
      }
    }

    function removeVoiceAudioPlayer(peerId) {
      var audio = voiceAudioPlayers[peerId];
      if (!audio) return;
      try {
        audio.pause();
      } catch (error) {
        /* ignore */
      }
      audio.srcObject = null;
      if (audio.parentNode) audio.parentNode.removeChild(audio);
      delete voiceAudioPlayers[peerId];
    }

    function attachVoiceAnalyser(key, stream) {
      if (!key || !stream) return;
      var ctx = audioContext();
      if (!ctx) return;
      try {
        detachVoiceAnalyser(key);
        var source = ctx.createMediaStreamSource(stream);
        var analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.6;
        source.connect(analyser);
        speakingAudio.sources[key] = source;
        speakingAudio.analysers[key] = analyser;
        startSpeakingLoop();
      } catch (error) {
        /* audio level display is optional */
      }
    }

    function applySpeaking(next) {
      var keys = {};
      Object.keys(state.speaking || {}).forEach(function (key) {
        keys[key] = true;
      });
      Object.keys(next || {}).forEach(function (key) {
        keys[key] = true;
      });
      Object.keys(keys).forEach(function (key) {
        if (next && next[key]) state.speaking[key] = true;
        else delete state.speaking[key];
      });
      refreshSpeakingChips();
    }

    function startSpeakingLoop() {
      if (speakingAudio.timer !== null) return;
      var buffer = new Uint8Array(512);
      speakingAudio.timer = window.setInterval(function () {
        var voice = state.voice;
        if (!voice) return;
        var selfId = state.user ? state.user.id : null;
        var silent = !!voice.muted || !!voice.deafened;
        var next = {};
        Object.keys(speakingAudio.analysers).forEach(function (key) {
          var analyser = speakingAudio.analysers[key];
          if (!analyser) return;
          try {
            analyser.getByteTimeDomainData(buffer);
          } catch (error) {
            return;
          }
          var sum = 0;
          for (var i = 0; i < buffer.length; i += 1) {
            var value = (buffer[i] - 128) / 128;
            sum += value * value;
          }
          var rms = Math.sqrt(sum / buffer.length);
          if (key === selfId) {
            if (!silent && rms > 0.035) next[selfId] = true;
          } else if (rms > 0.035) {
            next[key] = true;
          }
        });
        applySpeaking(next);
      }, 110);
    }

    function stopSpeakingAudio() {
      if (speakingAudio.timer !== null) {
        window.clearInterval(speakingAudio.timer);
        speakingAudio.timer = null;
      }
      Object.keys(speakingAudio.sources).forEach(function (key) {
        try {
          speakingAudio.sources[key].disconnect();
        } catch (error) {
          /* ignore */
        }
      });
      Object.keys(speakingAudio.analysers).forEach(function (key) {
        try {
          speakingAudio.analysers[key].disconnect();
        } catch (error) {
          /* ignore */
        }
      });
      speakingAudio.sources = {};
      speakingAudio.analysers = {};
      try {
        if (speakingAudio.ctx && speakingAudio.ctx.close) speakingAudio.ctx.close();
      } catch (error) {
        /* ignore */
      }
      speakingAudio.ctx = null;
      state.speaking = {};
      refreshSpeakingChips();
    }

    var livekitLoader = null;
    function ensureLivekitClient() {
      if (window.LivekitClient && typeof window.LivekitClient.Room === 'function') {
        return Promise.resolve(window.LivekitClient);
      }
      if (livekitLoader) return livekitLoader;
      livekitLoader = new Promise(function (resolve, reject) {
        var script = document.createElement('script');
        script.src = '/assets/livekit-client.js';
        script.async = true;
        script.onload = function () {
          if (window.LivekitClient && typeof window.LivekitClient.Room === 'function') {
            resolve(window.LivekitClient);
          } else {
            reject(new Error('LiveKit SDK did not initialize.'));
          }
        };
        script.onerror = function () {
          reject(new Error('Could not load the LiveKit SDK.'));
        };
        document.head.appendChild(script);
      });
      return livekitLoader;
    }

    function sfuShouldPublish(voice) {
      if (!voice) return false;
      if (voice.kind === 'stage') return voice.stageRole === 'speaker';
      return true;
    }

    function voiceSfuPublishOptions() {
      var kbps = voiceBitrateKbps();
      return {
        audioPreset: { maxBitrate: kbps * 1000, priority: 'high' },
        dtx: false,
        red: true,
        forceStereo: false,
      };
    }

    function retuneVoiceSfu() {
      var voice = state.voice;
      if (
        !voice ||
        !voice.sfuRoom ||
        !voice.sfu ||
        voice.sfu.status !== 'connected' ||
        !voice.sfuAudioPublished ||
        !sfuShouldPublish(voice)
      ) {
        return;
      }
      var participant = voice.sfuRoom.localParticipant;
      var track =
        voice.sfuAudioTrack ||
        (voice.localStream && voice.localStream.getAudioTracks
          ? voice.localStream.getAudioTracks()[0]
          : null);
      if (!participant || !track || typeof participant.unpublishTrack !== 'function') return;
      voice.sfuAudioPublished = false;
      voice.sfuAudioTrack = null;
      voice.sfuPublishing = true;
      var republish = function () {
        voice.sfuPublishing = false;
        if (state.voice !== voice) return;
        syncSfuAudio(voice);
      };
      try {
        var removed = participant.unpublishTrack(track, false);
        if (removed && removed.then) {
          removed.then(republish, republish);
          return;
        }
      } catch (error) {
        /* publish again below */
      }
      republish();
    }

    function syncSfuAudio(voice) {
      if (!voice || state.voice !== voice || !voice.sfuRoom || !voice.sfu || voice.sfu.status !== 'connected') {
        return;
      }
      var participant = voice.sfuRoom.localParticipant;
      if (!participant) return;
      var track =
        voice.localStream && voice.localStream.getAudioTracks
          ? voice.localStream.getAudioTracks()[0]
          : null;
      var should = sfuShouldPublish(voice) && !!track;
      if (!should && voice.sfuAudioPublished) {
        var oldTrack = voice.sfuAudioTrack || track;
        voice.sfuAudioPublished = false;
        voice.sfuAudioTrack = null;
        try {
          var removed = participant.unpublishTrack(oldTrack, true);
          if (removed && removed.catch) removed.catch(function () {});
        } catch (error) {
          /* ignore */
        }
        return;
      }
      if (!should || voice.sfuAudioPublished || voice.sfuPublishing) return;
      voice.sfuPublishing = true;
      var attempt = function (remaining) {
        if (
          state.voice !== voice ||
          !voice.sfuRoom ||
          !voice.sfu ||
          voice.sfu.status !== 'connected' ||
          !sfuShouldPublish(voice)
        ) {
          voice.sfuPublishing = false;
          return;
        }
        var publishing;
        try {
          publishing = participant.publishTrack(track, voiceSfuPublishOptions());
        } catch (error) {
          publishing = Promise.reject(error);
        }
        Promise.resolve(publishing)
          .then(function () {
            if (state.voice !== voice || !voice.sfuRoom || voice.sfu.status !== 'connected') {
              voice.sfuPublishing = false;
              return;
            }
            if (!sfuShouldPublish(voice)) {
              voice.sfuPublishing = false;
              try {
                participant.unpublishTrack(track, true);
              } catch (error) {
                /* ignore */
              }
              return;
            }
            voice.sfuPublishing = false;
            voice.sfuAudioPublished = true;
            voice.sfuAudioTrack = track;
          })
          .catch(function () {
            if (remaining > 0 && state.voice === voice && sfuShouldPublish(voice)) {
              window.setTimeout(function () {
                attempt(remaining - 1);
              }, 400);
            } else {
              voice.sfuPublishing = false;
            }
          });
      };
      attempt(10);
    }

    async function startSfuJoin(voice, roomId, kind) {
      if (!voice) return 'mesh';
      var tokenUrl = null;
      if (kind === 'voice' || kind === 'stage') {
        if (!findChannel(roomId)) return 'mesh';
        tokenUrl = '/api/channels/' + encodeURIComponent(roomId) + '/voice/sfu-token';
      } else if (kind === 'dm') {
        var dmId = String(roomId).indexOf('dm:') === 0 ? String(roomId).slice(3) : '';
        if (!dmId) return 'mesh';
        tokenUrl = '/api/dms/' + encodeURIComponent(dmId) + '/call/sfu-token';
      } else if (kind === 'hangout') {
        var hangoutId = String(roomId).indexOf('hangout:') === 0 ? String(roomId).slice(8) : '';
        if (!hangoutId) return 'mesh';
        tokenUrl = '/api/hangouts/' + encodeURIComponent(hangoutId) + '/call/sfu-token';
      } else {
        return 'mesh';
      }
      voice.sfu = { status: 'checking' };
      renderVoicePanel();
      var data;
      try {
        data = await api(tokenUrl, {
          method: 'POST',
          body: {},
        });
      } catch (error) {
        data = null;
      }
      if (state.voice !== voice) return 'mesh';
      if (!data || !data.enabled || !data.token || !data.url) {
        voice.sfu = { status: 'mesh' };
        renderVoicePanel();
        return 'mesh';
      }
      var sdk;
      try {
        sdk = await ensureLivekitClient();
      } catch (error) {
        if (state.voice !== voice) return 'mesh';
        voice.sfu = {
          status: 'sdk-missing',
          token: data.token,
          url: data.url,
          room: data.room,
          canPublish: !!data.canPublish,
        };
        renderVoicePanel();
        return 'sdk-missing';
      }
      if (state.voice !== voice) return 'mesh';
      try {
        var room = new sdk.Room();
        voice.sfuRoom = room;
        room.on('trackSubscribed', function (track, publication, participant) {
          var peerId = participant && participant.identity ? String(participant.identity) : 'sfu';
          var stream =
            track && track.mediaStreamTrack ? new MediaStream([track.mediaStreamTrack]) : null;
          if (!stream || !state.voice) return;
          state.remoteStreams[peerId] = stream;
          syncVoiceAudioPlayer(peerId, stream, !!(state.voice && state.voice.deafened));
          attachVoiceAnalyser(peerId, stream);
          renderVoicePanel();
        });
        room.on('participantDisconnected', function (participant) {
          if (!participant || !participant.identity) return;
          closeVoicePeer(String(participant.identity));
          renderVoicePanel();
        });
        room.on('disconnected', function () {
          if (state.voice !== voice || voice.sfuRefreshing) return;
          voice.sfu = { status: 'mesh' };
          voice.sfuRoom = null;
          voice.sfuAudioPublished = false;
          voice.sfuAudioTrack = null;
          voice.sfuPublishing = false;
          connectMeshPeers(voice);
          renderVoicePanel();
        });
        await room.connect(data.url, data.token);
        if (state.voice !== voice) {
          try {
            room.disconnect();
          } catch (error) {
            /* ignore */
          }
          return 'mesh';
        }
        voice.sfu = {
          status: 'connected',
          token: data.token,
          url: data.url,
          room: data.room,
          canPublish: !!data.canPublish,
        };
        pauseMeshAudio(voice);
        syncSfuAudio(voice);
        renderVoicePanel();
        return 'connected';
      } catch (error) {
        if (state.voice === voice) {
          voice.sfu = { status: 'mesh' };
          voice.sfuRoom = null;
          renderVoicePanel();
        }
        return 'mesh';
      }
    }

    function pauseMeshAudio(voice) {
      if (!voice || !voice.localStream) return;
      var track = voice.localStream.getAudioTracks ? voice.localStream.getAudioTracks()[0] : null;
      if (!track) return;
      if (!voice.sfuMeshAudioSenders) voice.sfuMeshAudioSenders = [];
      Object.keys(voice.pcs || {}).forEach(function (peerId) {
        var pc = voice.pcs[peerId];
        if (!pc) return;
        try {
          pc.getSenders().forEach(function (sender) {
            if (!sender || !sender.track || sender.track.kind !== 'audio') return;
            if (voice.sfuMeshAudioSenders.indexOf(sender) === -1) {
              voice.sfuMeshAudioSenders.push(sender);
            }
            try {
              var paused = sender.replaceTrack(null);
              if (paused && paused.catch) paused.catch(function () {});
            } catch (error) {
              /* ignore */
            }
          });
        } catch (error) {
          /* ignore */
        }
      });
    }

    function resumeMeshAudio(voice) {
      if (!voice) return;
      var senders = voice.sfuMeshAudioSenders || [];
      if (!senders.length) return;
      var track =
        voice.localStream && voice.localStream.getAudioTracks
          ? voice.localStream.getAudioTracks()[0]
          : null;
      voice.sfuMeshAudioSenders = [];
      if (!track) return;
      senders.forEach(function (sender) {
        try {
          var resumed = sender.replaceTrack(track);
          if (resumed && resumed.catch) resumed.catch(function () {});
        } catch (error) {
          /* ignore */
        }
      });
    }

    function connectMeshPeers(voice) {
      if (!voice || state.voice !== voice) return;
      if (voice.sfu && voice.sfu.status === 'connected') return;
      resumeMeshAudio(voice);
      var myId = state.user ? state.user.id : '';
      (voice.peers || []).forEach(function (peerId) {
        if (!peerId || peerId === myId) return;
        voicePeerConnection(peerId);
        if (myId && myId < peerId) startVoiceOffer(peerId);
      });
    }

    function sendSocket(payload) {
      if (!state.socket || state.socket.readyState !== 1) return false;
      try {
        state.socket.send(JSON.stringify(payload));
        return true;
      } catch (error) {
        return false;
      }
    }

    async function ensureRtcConfig() {
      if (state.rtcConfig) return state.rtcConfig;
      try {
        state.rtcConfig = await api('/api/rtc-config');
      } catch (error) {
        state.rtcConfig = { iceServers: [] };
      }
      if (!state.rtcConfig || !Array.isArray(state.rtcConfig.iceServers)) {
        state.rtcConfig = { iceServers: [] };
      }
      return state.rtcConfig;
    }

    function voiceRoomTitle(roomId) {
      if (String(roomId).indexOf('dm:') === 0) {
        var dmId = String(roomId).slice(3);
        var entry = findDmEntry(dmId);
        return entry && entry.dm ? dmTitle(entry.dm) : 'Direct call';
      }
      if (String(roomId).indexOf('hangout:') === 0) {
        var hangout = findHangout(String(roomId).slice(8));
        return hangout ? hangout.name || 'Hangout' : 'Hangout';
      }
      var found = findChannel(roomId);
      if (found && found.channel) return '#' + (found.channel.name || 'voice');
      return 'Voice room';
    }

    function closeVoicePeer(peerId) {
      if (!state.voice) return;
      detachVoiceAnalyser(peerId);
      var pc = state.voice.pcs[peerId];
      if (pc) {
        try {
          pc.onicecandidate = null;
          pc.ontrack = null;
          pc.close();
        } catch (error) {
          /* already closed */
        }
        delete state.voice.pcs[peerId];
      }
      delete state.voice.candidates[peerId];
      delete state.remoteStreams[peerId];
      removeVoiceAudioPlayer(peerId);
      state.voice.peers = state.voice.peers.filter(function (id) {
        return id !== peerId;
      });
    }

    function cleanupLocalVoice() {
      var voice = state.voice;
      if (voice) {
        voice.sfuRefreshing = true;
        if (voice.sfuRoom) {
          try {
            voice.sfuRoom.disconnect();
          } catch (error) {
            /* ignore */
          }
        }
        Object.keys(voice.pcs || {}).forEach(function (peerId) {
          try {
            var pc = voice.pcs[peerId];
            pc.onicecandidate = null;
            pc.ontrack = null;
            pc.close();
          } catch (error) {
            /* ignore */
          }
          delete state.remoteStreams[peerId];
        });
        [voice.localStream, voice.videoStream, voice.screenStream].forEach(function (stream) {
          if (!stream) return;
          try {
            stream.getTracks().forEach(function (track) {
              track.stop();
            });
          } catch (error) {
            /* ignore */
          }
        });
        if (voice.kind === 'dm' && voice.dmId) {
          state.call = { incoming: null, active: false, dmId: null, roomId: null };
        }
      }
      Object.keys(state.remoteStreams || {}).forEach(function (peerId) {
        detachVoiceAnalyser(peerId);
        removeVoiceAudioPlayer(peerId);
        delete state.remoteStreams[peerId];
      });
      Object.keys(voiceAudioPlayers || {}).forEach(removeVoiceAudioPlayer);
      stopSpeakingAudio();
      state.soundboard.open = false;
      state.soundboard.sounds = [];
      state.soundboard.error = null;
      state.soundboard.roomId = null;
      state.voice = null;
      state.pendingVoiceJoin = null;
    }

    async function ensureLocalMedia(voice, includeVideo) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        voice.muted = true;
        sendSocket({ type: 'voice:state', channelId: voice.roomId, muted: true });
        pushToast('This browser cannot open a microphone. You joined muted.', 'error');
        return;
      }
      try {
        var stream = await navigator.mediaDevices.getUserMedia({ audio: voiceAudioConstraints(), video: false });
        if (state.voice !== voice) {
          stream.getTracks().forEach(function (track) {
            track.stop();
          });
          return;
        }
        voice.localStream = stream;
        stream.getAudioTracks().forEach(function (track) {
          track.enabled = !voice.muted;
        });
        if (state.user && state.user.id) attachVoiceAnalyser(state.user.id, stream);
      } catch (error) {
        voice.muted = true;
        if (state.voice === voice) {
          sendSocket({ type: 'voice:state', channelId: voice.roomId, muted: true });
          pushToast('Microphone permission was not granted. You joined muted.', 'error');
        }
      }
    }

    function sendRtc(to, data) {
      if (!state.voice || !state.voice.roomId || !to) return;
      sendSocket({ type: 'rtc', to: to, channelId: state.voice.roomId, data: data });
    }

    function flushVoiceCandidates(peerId, pc) {
      if (!state.voice) return;
      var queue = state.voice.candidates[peerId] || [];
      state.voice.candidates[peerId] = [];
      queue.forEach(function (candidate) {
        pc.addIceCandidate(candidate).catch(function () {
          /* ignore late candidates */
        });
      });
    }

    function voicePeerConnection(peerId) {
      if (!state.voice || !peerId) return null;
      if (state.voice.pcs[peerId]) return state.voice.pcs[peerId];
      if (typeof RTCPeerConnection === 'undefined') return null;
      var iceServers = (state.rtcConfig && state.rtcConfig.iceServers) || [];
      var pc = new RTCPeerConnection({
        iceServers: iceServers,
        bundlePolicy: 'max-bundle',
        iceCandidatePoolSize: 2,
      });
      state.voice.pcs[peerId] = pc;
      state.voice.candidates[peerId] = [];
      if (state.voice.localStream) {
        state.voice.localStream.getTracks().forEach(function (track) {
          try {
            var audioSender = pc.addTrack(track, state.voice.localStream);
            if (track.kind === 'audio') tuneVoiceSender(audioSender);
          } catch (error) {
            /* ignore */
          }
        });
      }
      if (state.voice.videoTrack && state.voice.videoStream) {
        try {
          pc.addTrack(state.voice.videoTrack, state.voice.videoStream);
        } catch (error) {
          /* ignore */
        }
      }
      if (state.voice.screenTrack && state.voice.screenStream) {
        try {
          pc.addTrack(state.voice.screenTrack, state.voice.screenStream);
        } catch (error) {
          /* ignore */
        }
      }
      pc.onicecandidate = function (event) {
        if (event.candidate) {
          sendRtc(peerId, { kind: 'ice', candidate: event.candidate });
        }
      };
      pc.ontrack = function (event) {
        var stream =
          event.streams && event.streams[0]
            ? event.streams[0]
            : new MediaStream([event.track]);
        state.remoteStreams[peerId] = stream;
        if (event.track && event.track.kind === 'audio') {
          try {
            event.receiver.jitterBufferTarget = 60;
          } catch (error) {
            /* keep the browser default */
          }
        }
        syncVoiceAudioPlayer(peerId, stream, !!(state.voice && state.voice.deafened));
        attachVoiceAnalyser(peerId, stream);
        if (state.voice) {
          var room = voicePresenceFor(state.voice.roomId);
          if (!room[peerId]) room[peerId] = { userId: peerId };
          room[peerId].video = stream
            .getVideoTracks()
            .some(function (track) {
              return track.readyState === 'live';
            });
          renderVoicePanel();
        }
      };
      return pc;
    }

    async function startVoiceOffer(peerId) {
      var pc = voicePeerConnection(peerId);
      if (!pc) return;
      try {
        var offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendRtc(peerId, { kind: 'offer', sdp: pc.localDescription });
      } catch (error) {
        /* negotiation retries on the next event */
      }
    }

    async function renegotiateVoice() {
      if (!state.voice) return;
      var peers = Object.keys(state.voice.pcs || {});
      for (var i = 0; i < peers.length; i += 1) {
        await startVoiceOffer(peers[i]);
      }
    }

    function broadcastVoiceMediaState() {
      if (!state.voice) return;
      var payload = {
        kind: 'media-state',
        video: !!(state.voice.videoTrack || state.voice.screenTrack),
        screen: !!state.voice.screenTrack,
      };
      Object.keys(state.voice.pcs || {}).forEach(function (peerId) {
        sendRtc(peerId, payload);
      });
    }

    async function handleRtcMessage(data) {
      if (!state.voice || !data || data.channelId !== state.voice.roomId) return;
      var from = String(data.from || '');
      var payload = data.data && typeof data.data === 'object' ? data.data : null;
      if (!from || !payload) return;
      if (payload.kind === 'media-state') {
        var room = voicePresenceFor(state.voice.roomId);
        if (!room[from]) room[from] = { userId: from };
        room[from].video = !!payload.video;
        room[from].screen = !!payload.screen;
        renderVoicePanel();
        return;
      }
      var pc = voicePeerConnection(from);
      if (!pc) return;
      try {
        if (payload.kind === 'offer' && payload.sdp) {
          await pc.setRemoteDescription(payload.sdp);
          flushVoiceCandidates(from, pc);
          var answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          sendRtc(from, { kind: 'answer', sdp: pc.localDescription });
        } else if (payload.kind === 'answer' && payload.sdp) {
          await pc.setRemoteDescription(payload.sdp);
          flushVoiceCandidates(from, pc);
        } else if (payload.kind === 'ice' && payload.candidate) {
          if (pc.remoteDescription && pc.remoteDescription.type) {
            pc.addIceCandidate(payload.candidate).catch(function () {
              /* ignore */
            });
          } else {
            state.voice.candidates[from].push(payload.candidate);
          }
        }
      } catch (error) {
        /* a failed handshake is retried by the next offer */
      }
    }

    async function joinVoiceRoom(roomId, opts) {
      opts = opts || {};
      if (!roomId) return;
      if (state.voice && state.voice.roomId === roomId) return;
      if (!state.socket || state.socket.readyState !== 1) {
        showNotice('The realtime connection is not ready. Try again in a moment.');
        return;
      }
      if (state.voice && state.voice.roomId) {
        sendSocket({ type: 'voice:leave', channelId: state.voice.roomId });
        cleanupLocalVoice();
      }
      var kind = opts.kind || voiceKindForRoom(roomId);
      var dmId = opts.dmId || (String(roomId).indexOf('dm:') === 0 ? String(roomId).slice(3) : null);
      var muted = !!opts.muted;
      state.pendingVoiceJoin = { roomId: roomId, kind: kind, dmId: dmId, muted: muted, deafened: !!opts.deafened };
      if (!sendSocket({ type: 'voice:join', channelId: roomId, muted: muted, deafened: !!opts.deafened })) {
        state.pendingVoiceJoin = null;
        showNotice('Could not send the join request.');
        return;
      }
      if (kind === 'dm') {
        state.call = { incoming: null, active: true, dmId: dmId, roomId: roomId };
        renderCallBanner();
        renderChatHeader();
      }
      setComposerHint('Joining voice…', false);
    }

    async function handleVoiceJoined(data) {
      var pending = state.pendingVoiceJoin || {
        roomId: data.channelId,
        kind: voiceKindForRoom(data.channelId),
        muted: false,
        deafened: false,
      };
      state.pendingVoiceJoin = null;
      var roomId = String(data.channelId || pending.roomId || '');
      if (!roomId) return;
      var kind = pending.kind || voiceKindForRoom(roomId);
      var muted = !!pending.muted || data.stageRole === 'listener';
      state.voice = {
        roomId: roomId,
        kind: kind,
        dmId: pending.dmId || (roomId.indexOf('dm:') === 0 ? roomId.slice(3) : null),
        muted: muted,
        deafened: !!pending.deafened,
        video: false,
        screen: false,
        stageRole: data.stageRole || null,
        handRaised: false,
        localStream: null,
        videoTrack: null,
        videoStream: null,
        screenTrack: null,
        screenStream: null,
        pcs: {},
        candidates: {},
        peers: [],
        sfu: { status: 'mesh' },
        sfuRoom: null,
      };
      var myId = state.user ? state.user.id : '';
      var room = voicePresenceFor(roomId);
      if (myId) {
        room[myId] = {
          userId: myId,
          muted: state.voice.muted,
          deafened: state.voice.deafened,
          stageRole: state.voice.stageRole,
          handRaised: false,
          handRaisedAt: null,
        };
      }
      if (Array.isArray(data.seats)) {
        data.seats.forEach(function (seat) {
          if (!seat || !seat.userId) return;
          room[seat.userId] = Object.assign({ userId: seat.userId }, room[seat.userId] || {}, seat);
        });
      }
      var peers = Array.isArray(data.peers) ? data.peers.slice() : [];
      peers.forEach(function (peerId) {
        if (!room[peerId]) room[peerId] = { userId: peerId };
      });
      state.voice.peers = peers;
      if (kind === 'dm') {
        state.call = { incoming: null, active: true, dmId: state.voice.dmId, roomId: roomId };
      }
      setComposerHint('', false);
      renderAll();
      var expected = state.voice;
      await ensureRtcConfig();
      if (state.voice !== expected) return;
      await ensureLocalMedia(expected, false);
      var voice = state.voice;
      if (!voice || voice !== expected || voice.roomId !== roomId) return;
      renderAll();
      startSfuJoin(voice, roomId, kind).then(function (status) {
        if (state.voice !== voice) return;
        if (status !== 'connected') connectMeshPeers(voice);
      });
    }

    function leaveVoiceRoom() {
      var voice = state.voice;
      if (voice && voice.roomId) {
        sendSocket({ type: 'voice:leave', channelId: voice.roomId });
        var room = state.voicePresence[voice.roomId];
        if (room && state.user) delete room[state.user.id];
      }
      cleanupLocalVoice();
      setComposerHint('', false);
      renderAll();
    }

    function setVoiceMuted(muted) {
      if (!state.voice) return;
      if (!muted && state.voice.stageRole === 'listener') {
        pushToast('Stage listeners cannot unmute. Ask a moderator to invite you to speak.', 'error');
        return;
      }
      state.voice.muted = !!muted;
      if (state.voice.localStream) {
        state.voice.localStream.getAudioTracks().forEach(function (track) {
          track.enabled = !state.voice.muted;
        });
      }
      var room = voicePresenceFor(state.voice.roomId);
      var self = state.user ? room[state.user.id] : null;
      if (self) self.muted = state.voice.muted;
      sendSocket({ type: 'voice:state', channelId: state.voice.roomId, muted: state.voice.muted });
      renderVoicePanel();
      renderChannels();
    }

    function setVoiceDeafened(deafened) {
      if (!state.voice) return;
      state.voice.deafened = !!deafened;
      if (state.voice.deafened && !state.voice.muted) setVoiceMuted(true);
      Object.keys(voiceAudioPlayers || {}).forEach(function (peerId) {
        voiceAudioPlayers[peerId].muted = !!state.voice.deafened;
      });
      var room = voicePresenceFor(state.voice.roomId);
      var self = state.user ? room[state.user.id] : null;
      if (self) self.deafened = state.voice.deafened;
      sendSocket({
        type: 'voice:state',
        channelId: state.voice.roomId,
        muted: state.voice.muted,
        deafened: state.voice.deafened,
      });
      renderVoicePanel();
    }

    async function toggleVoiceVideo() {
      if (!state.voice) return;
      var voice = state.voice;
      if (voice.videoTrack) {
        var oldTrack = voice.videoTrack;
        Object.keys(voice.pcs).forEach(function (peerId) {
          var pc = voice.pcs[peerId];
          pc.getSenders().forEach(function (sender) {
            if (sender.track === oldTrack) {
              try {
                pc.removeTrack(sender);
              } catch (error) {
                /* ignore */
              }
            }
          });
        });
        oldTrack.stop();
        if (voice.videoStream) {
          voice.videoStream.getTracks().forEach(function (track) {
            track.stop();
          });
        }
        voice.videoTrack = null;
        voice.videoStream = null;
        broadcastVoiceMediaState();
        await renegotiateVoice();
        renderVoicePanel();
        return;
      }
      if (voice.screenTrack) await stopVoiceScreen();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        pushToast('This browser cannot open a camera.', 'error');
        return;
      }
      try {
        var stream = await navigator.mediaDevices.getUserMedia({ video: true });
        if (state.voice !== voice) {
          stream.getTracks().forEach(function (track) {
            track.stop();
          });
          return;
        }
        var track = stream.getVideoTracks()[0];
        if (!track) throw new Error('No camera track.');
        voice.videoTrack = track;
        voice.videoStream = stream;
        Object.keys(voice.pcs).forEach(function (peerId) {
          try {
            voice.pcs[peerId].addTrack(track, stream);
          } catch (error) {
            /* ignore */
          }
        });
        broadcastVoiceMediaState();
        await renegotiateVoice();
        renderVoicePanel();
      } catch (error) {
        pushToast('Could not start the camera: ' + (error.message || 'permission denied'), 'error');
      }
    }

    async function stopVoiceScreen() {
      var voice = state.voice;
      if (!voice || !voice.screenTrack) return;
      var track = voice.screenTrack;
      Object.keys(voice.pcs).forEach(function (peerId) {
        var pc = voice.pcs[peerId];
        pc.getSenders().forEach(function (sender) {
          if (sender.track === track) {
            try {
              pc.removeTrack(sender);
            } catch (error) {
              /* ignore */
            }
          }
        });
      });
      try {
        track.stop();
      } catch (error) {
        /* ignore */
      }
      voice.screenTrack = null;
      voice.screenStream = null;
      voice.screen = false;
      broadcastVoiceMediaState();
      await renegotiateVoice();
      renderVoicePanel();
    }

    async function toggleVoiceScreen() {
      if (!state.voice) return;
      var voice = state.voice;
      if (voice.screenTrack) {
        await stopVoiceScreen();
        return;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
        pushToast('Screen sharing is not available in this browser.', 'error');
        return;
      }
      if (voice.videoTrack) await toggleVoiceVideo();
      try {
        var stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
        if (state.voice !== voice) {
          stream.getTracks().forEach(function (track) {
            track.stop();
          });
          return;
        }
        var track = stream.getVideoTracks()[0];
        if (!track) throw new Error('No screen track.');
        voice.screenTrack = track;
        voice.screenStream = stream;
        voice.screen = true;
        track.addEventListener('ended', function () {
          if (state.voice === voice && voice.screenTrack === track) stopVoiceScreen();
        });
        Object.keys(voice.pcs).forEach(function (peerId) {
          try {
            voice.pcs[peerId].addTrack(track, stream);
          } catch (error) {
            /* ignore */
          }
        });
        broadcastVoiceMediaState();
        await renegotiateVoice();
        renderVoicePanel();
      } catch (error) {
        pushToast('Could not share the screen: ' + (error.message || 'permission denied'), 'error');
      }
    }

    function voiceStageAction(action, extra) {
      if (!state.voice) return;
      var payload = { type: 'voice:stage', channelId: state.voice.roomId, action: action };
      if (extra && typeof extra === 'object') {
        Object.keys(extra).forEach(function (key) {
          payload[key] = extra[key];
        });
      }
      sendSocket(payload);
    }

    async function startDmCall(dmId) {
      if (!dmId) return;
      if (!state.socket || state.socket.readyState !== 1) {
        showNotice('The realtime connection is not ready. Try again in a moment.');
        return;
      }
      await joinVoiceRoom('dm:' + dmId, { kind: 'dm', dmId: dmId });
      if (!state.voice) {
        for (var i = 0; i < state.dms.length; i += 1) {
          if (state.dms[i].dm && state.dms[i].dm.id === dmId) {
            state.dms[i].dm.activeCall = { count: 1 };
            break;
          }
        }
        renderChatHeader();
        renderChannels();
      }
    }

    async function acceptIncomingCall(dmId) {
      var incoming = state.call && state.call.incoming;
      if (!incoming) return;
      dismissCallNotice(dmId);
      if (state.call.ringTimer) clearTimeout(state.call.ringTimer);
      var roomId = incoming.roomId || 'dm:' + dmId;
      state.call = { incoming: null, active: true, dmId: dmId, roomId: roomId, ringTimer: null };
      renderCallBanner();
      if (!findDmEntry(dmId)) {
        await loadDms();
      }
      if (findDmEntry(dmId)) openDm(dmId);
      await joinVoiceRoom(roomId, { kind: 'dm', dmId: dmId });
    }

    async function declineIncomingCall(dmId) {
      var incoming = state.call && state.call.incoming;
      if (incoming && incoming.dmId !== dmId) return;
      dismissCallNotice(dmId);
      if (state.call && state.call.ringTimer) clearTimeout(state.call.ringTimer);
      state.call = { incoming: null, active: false, dmId: null, roomId: null, ringTimer: null };
      renderCallBanner();
      if (!incoming) return;
      try {
        await api('/api/dms/' + encodeURIComponent(dmId) + '/decline-call', {
          method: 'POST',
          body: {},
        });
        pushToast('Call declined.');
      } catch (error) {
        pushToast(error.message || 'Could not decline the call.', 'error');
      }
      renderAll();
    }

    function endActiveCall() {
      if (state.call && state.call.ringTimer) clearTimeout(state.call.ringTimer);
      leaveVoiceRoom();
      state.call = { incoming: null, active: false, dmId: null, roomId: null, ringTimer: null };
      renderAll();
    }

    var incomingRing = { ctx: null, timer: null };

    function soundsOnSetting() {
      try {
        return localStorage.getItem('cove:sounds') !== 'off';
      } catch (error) {
        return true;
      }
    }

    function playIncomingRing() {
      if (!soundsOnSetting()) return;
      try {
        var Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return;
        if (!incomingRing.ctx) incomingRing.ctx = new Ctor();
        var ctx = incomingRing.ctx;
        if (ctx.state === 'suspended') void ctx.resume();
        var t = ctx.currentTime + 0.01;
        [659.25, 523.25].forEach(function (frequency, index) {
          var osc = ctx.createOscillator();
          var gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(frequency, t + index * 0.24);
          gain.gain.setValueAtTime(0, t + index * 0.24);
          gain.gain.linearRampToValueAtTime(0.06, t + index * 0.24 + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0001, t + index * 0.24 + 0.24);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(t + index * 0.24);
          osc.stop(t + index * 0.24 + 0.28);
        });
      } catch (error) {
        /* sound is a bonus */
      }
    }

    function startIncomingRingtone() {
      if (incomingRing.timer || !soundsOnSetting()) return;
      playIncomingRing();
      incomingRing.timer = window.setInterval(playIncomingRing, 2000);
    }

    function stopIncomingRingtone() {
      if (incomingRing.timer) {
        window.clearInterval(incomingRing.timer);
        incomingRing.timer = null;
      }
    }

    function renderCallBanner() {
      var banner = $('[data-call-banner]');
      if (!banner) return;
      var incoming = state.call && state.call.incoming;
      if (incoming) startIncomingRingtone();
      else stopIncomingRingtone();
      banner.textContent = '';
      if (incoming) {
        banner.hidden = false;
        var from = incoming.from || {};
        var fromName = from.displayName || from.username || 'Someone';
        banner.appendChild(el('div', 'call-text', 'Incoming call from ' + fromName + '…'));
        var incomingActions = el('div', 'call-actions');
        var accept = el('button', 'button small', 'Accept');
        accept.type = 'button';
        accept.setAttribute('data-call-accept', incoming.dmId);
        var decline = el('button', 'button ghost small', 'Decline');
        decline.type = 'button';
        decline.setAttribute('data-call-decline', incoming.dmId);
        incomingActions.appendChild(accept);
        incomingActions.appendChild(decline);
        banner.appendChild(incomingActions);
        return;
      }
      if (state.voice && state.voice.kind === 'dm') {
        banner.hidden = false;
        banner.appendChild(el('div', 'call-text', 'In call · ' + voiceRoomTitle(state.voice.roomId)));
        var activeActions = el('div', 'call-actions');
        var hangup = el('button', 'button ghost small', 'End call');
        hangup.type = 'button';
        hangup.setAttribute('data-call-end', state.voice.dmId || '');
        activeActions.appendChild(hangup);
        banner.appendChild(activeActions);
        return;
      }
      banner.hidden = true;
    }

    function renderVoicePanel() {
      var panel = $('[data-voice-panel]');
      if (!panel) return;
      panel.textContent = '';
      var active = state.voice;
      var channel = activeChannel();
      var roomId = null;
      if (active) roomId = active.roomId;
      else if (state.view === 'guild' && channel && (channel.type === 'voice' || channel.type === 'stage')) {
        roomId = channel.id;
      } else if (state.view === 'hangouts' && state.activeHangoutId) {
        roomId = 'hangout:' + state.activeHangoutId;
      }
      if (!roomId) {
        panel.hidden = true;
        return;
      }
      panel.hidden = false;
      var joined = !!(active && active.roomId === roomId);
      var kind = active ? active.kind : voiceKindForRoom(roomId);
      var room = state.voicePresence[roomId] || {};
      var head = el('div', 'voice-head');
      var title = el(
        'div',
        'voice-title',
        (kind === 'dm'
          ? 'Call · '
          : kind === 'stage'
            ? 'Stage · '
            : kind === 'hangout'
              ? 'Hangout · '
              : 'Voice · ') + voiceRoomTitle(roomId),
      );
      head.appendChild(title);
      var controls = el('div', 'voice-controls');
      if (joined) {
        var muteBtn = el('button', 'voice-model' + (active.muted ? ' on' : ''), active.muted ? 'Unmute' : 'Mute');
        muteBtn.type = 'button';
        muteBtn.setAttribute('data-voice-mute', '');
        muteBtn.setAttribute('aria-pressed', active.muted ? 'true' : 'false');
        controls.appendChild(muteBtn);
        var deafBtn = el('button', 'voice-model' + (active.deafened ? ' on' : ''), active.deafened ? 'Undeafen' : 'Deafen');
        deafBtn.type = 'button';
        deafBtn.setAttribute('data-voice-deafen', '');
        controls.appendChild(deafBtn);
        var videoBtn = el('button', 'voice-model' + (active.videoTrack ? ' on' : ''), active.videoTrack ? 'Camera off' : 'Camera');
        videoBtn.type = 'button';
        videoBtn.setAttribute('data-voice-video', '');
        controls.appendChild(videoBtn);
        var screenBtn = el('button', 'voice-model' + (active.screenTrack ? ' on' : ''), active.screenTrack ? 'Stop share' : 'Share screen');
        screenBtn.type = 'button';
        screenBtn.setAttribute('data-voice-screen', '');
        controls.appendChild(screenBtn);
        if (soundboardAvailable(roomId)) {
          var boardBtn = el(
            'button',
            'voice-model' +
              (state.soundboard.open && state.soundboard.roomId === roomId ? ' on' : ''),
            'Soundboard',
          );
          boardBtn.type = 'button';
          boardBtn.setAttribute('data-soundboard-toggle', '');
          boardBtn.setAttribute('aria-label', 'Soundboard');
          controls.appendChild(boardBtn);
        }
        if (active.kind === 'stage') {
          if (active.stageRole === 'listener') {
            var handBtn = el('button', 'voice-model' + (active.handRaised ? ' on' : ''), active.handRaised ? 'Lower hand' : 'Raise hand');
            handBtn.type = 'button';
            handBtn.setAttribute('data-voice-stage-hand', '');
            controls.appendChild(handBtn);
          }
          var roleText = active.stageRole === 'speaker' ? 'Speaker' : active.stageRole === 'listener' ? 'Listener' : 'Stage';
          controls.appendChild(el('span', 'voice-hint', roleText));
        }
        if (active.sfu && active.sfu.status === 'connected') {
          controls.appendChild(el('span', 'voice-hint live', 'SFU'));
        }
        var leaveBtn = el(
          'button',
          'voice-model leave',
          active.kind === 'dm' || active.kind === 'hangout' ? 'End call' : 'Leave',
        );
        leaveBtn.type = 'button';
        leaveBtn.setAttribute('data-voice-leave', roomId);
        controls.appendChild(leaveBtn);
      } else {
        var joinBtn = el(
          'button',
          'voice-model',
          kind === 'stage' ? 'Join stage' : kind === 'hangout' ? 'Join call' : 'Join voice',
        );
        joinBtn.type = 'button';
        joinBtn.setAttribute('data-voice-join', roomId);
        controls.appendChild(joinBtn);
      }
      head.appendChild(controls);
      panel.appendChild(head);
      if (joined && soundboardAvailable(roomId) && state.soundboard.open && state.soundboard.roomId === roomId) {
        var board = el('div', 'voice-soundboard');
        board.appendChild(el('div', 'soundboard-panel-title', 'Server soundboard'));
        if (state.soundboard.loading) {
          board.appendChild(el('div', 'channel-empty', 'Loading sounds…'));
        } else if (state.soundboard.error) {
          board.appendChild(el('div', 'channel-empty', state.soundboard.error));
        } else if (!state.soundboard.sounds.length) {
          board.appendChild(el('div', 'channel-empty', 'No sounds in this server yet.'));
        } else {
          var boardGrid = el('div', 'soundboard-grid');
          state.soundboard.sounds.forEach(function (sound) {
            if (!sound || !sound.id) return;
            var play = el('button', 'soundboard-sound', '🔊 ' + (sound.name || 'Sound'));
            play.type = 'button';
            play.setAttribute('data-soundboard-play', sound.id);
            play.title = 'Play ' + (sound.name || 'sound');
            boardGrid.appendChild(play);
          });
          board.appendChild(boardGrid);
        }
        panel.appendChild(board);
      }
      if (joined && active && active.sfu && active.sfu.status === 'sdk-missing') {
        panel.appendChild(
          el(
            'div',
            'voice-sfu-note',
            'SFU voice is configured on this server. This web client uses mesh voice because the LiveKit browser SDK is not loaded.',
          ),
        );
      }
      var ids = Object.keys(room);
      if (joined && state.user && ids.indexOf(state.user.id) === -1) ids.unshift(state.user.id);
      var speakingNames = [];
      if (ids.length) {
        var participants = el('div', 'voice-participants');
        ids.sort(function (a, b) {
          if (state.user && a === state.user.id) return -1;
          if (state.user && b === state.user.id) return 1;
          return 0;
        });
        ids.forEach(function (userId) {
          var info = room[userId] || { userId: userId };
          var isSelf = state.user && userId === state.user.id;
          if (!joined && isSelf) return;
          var user = voiceUserFor(userId);
          var speakingNow = joined && !!(state.speaking && state.speaking[userId]);
          if (speakingNow) speakingNames.push(user ? memberLabel(user) : 'User');
          var chip = el(
            'span',
            'voice-participant' + (isSelf ? ' self' : '') + (speakingNow ? ' speaking' : ''),
          );
          chip.setAttribute('data-voice-user', userId);
          if (info.handRaised) chip.appendChild(el('span', 'v-hand', '✋'));
          chip.appendChild(el('span', 'v-name', (user ? memberLabel(user) : 'User') + (isSelf ? ' (you)' : '')));
          var speakDot = el('span', 'v-speaking-dot', '●');
          speakDot.hidden = !speakingNow;
          speakDot.title = 'Speaking';
          speakDot.setAttribute('aria-label', 'Speaking');
          chip.appendChild(speakDot);
          if (active && active.kind === 'stage') {
            var role = info.stageRole === 'speaker' ? 'Speaker' : info.stageRole === 'listener' ? 'Listener' : '';
            if (role) chip.appendChild(el('span', 'v-role', role));
          }
          if (info.muted) {
            var muteMark = el('span', 'v-muted', '🔇');
            muteMark.title = 'Muted';
            chip.appendChild(muteMark);
          }
          if (info.screen) chip.appendChild(el('span', 'v-screen', '🖥'));
          else if (info.video) chip.appendChild(el('span', 'v-video', '🎥'));
          if (active && active.kind === 'stage' && !isSelf) {
            var vActions = el('span', 'v-actions');
            if (info.stageRole === 'speaker') {
              var toAudience = el('button', '', 'To audience');
              toAudience.type = 'button';
              toAudience.setAttribute('data-voice-stage-audience', userId);
              vActions.appendChild(toAudience);
            } else {
              var invite = el('button', '', 'Invite');
              invite.type = 'button';
              invite.setAttribute('data-voice-stage-invite', userId);
              vActions.appendChild(invite);
            }
            if (vActions.childNodes.length) chip.appendChild(vActions);
          }
          participants.appendChild(chip);
        });
        panel.appendChild(participants);
      }
      if (joined && speakingNames.length) {
        panel.appendChild(el('div', 'voice-speaking-summary', 'Speaking: ' + speakingNames.join(', ')));
      }
      if (joined) {
        var media = el('div', 'voice-media');
        var localStream = active.screenStream || active.videoStream;
        if (localStream) {
          var localVideo = document.createElement('video');
          localVideo.className = 'local-video';
          localVideo.muted = true;
          localVideo.autoplay = true;
          localVideo.playsInline = true;
          localVideo.srcObject = localStream;
          media.appendChild(localVideo);
        }
        Object.keys(state.remoteStreams || {}).forEach(function (peerId) {
          var stream = state.remoteStreams[peerId];
          if (!stream) return;
          syncVoiceAudioPlayer(peerId, stream, !!active.deafened);
          var hasVideo = stream.getVideoTracks().some(function (track) {
            return track.readyState === 'live';
          });
          if (hasVideo) {
            var remoteVideo = document.createElement('video');
            remoteVideo.className = 'remote-video';
            remoteVideo.autoplay = true;
            remoteVideo.muted = true;
            remoteVideo.playsInline = true;
            remoteVideo.srcObject = stream;
            media.appendChild(remoteVideo);
          }
        });
        if (media.childNodes.length) panel.appendChild(media);
      }
    }

    function handleApiFailure(error, fallback) {
      if (error && error.status === 401) {
        window.location.href = '/login';
        return;
      }
      pushToast((error && error.message) || fallback || 'Something went wrong.', 'error');
    }

    async function toggleReaction(messageId, emoji) {
      if (!messageId || !emoji || state.view !== 'guild') return;
      state.reactionPickerFor = null;
      try {
        var result = await api('/api/messages/' + encodeURIComponent(messageId) + '/reactions', {
          method: 'POST',
          body: { emoji: emoji },
        });
        if (result && result.message) upsertMessage(result.message, false);
        renderMessages();
      } catch (error) {
        handleApiFailure(error, 'Could not update the reaction.');
        renderMessages();
      }
    }

    async function toggleSaveById(messageId) {
      if (!messageId) return;
      var message = findActiveMessage(messageId);
      var isDm = state.view === 'dms' || !!(message && message.dmId);
      var saved = !!state.savedIds[messageId];
      var base = isDm ? '/api/dm-messages/' : '/api/messages/';
      try {
        await api(base + encodeURIComponent(messageId) + '/save', { method: saved ? 'DELETE' : 'PUT' });
        if (saved) delete state.savedIds[messageId];
        else state.savedIds[messageId] = true;
        renderMessages();
        if (state.sidePanel === 'saved') loadSaved();
        pushToast(saved ? 'Removed from saved.' : 'Saved message.', 'success');
      } catch (error) {
        handleApiFailure(error, 'Could not update saved messages.');
      }
    }

    async function removeSavedItem(messageId, isDm) {
      if (!messageId) return;
      try {
        await api(
          (isDm ? '/api/dm-messages/' : '/api/messages/') + encodeURIComponent(messageId) + '/save',
          { method: 'DELETE' },
        );
        delete state.savedIds[messageId];
        if (Array.isArray(state.saved)) {
          state.saved = state.saved.filter(function (item) {
            return item.id !== messageId;
          });
        }
        renderSidePanel();
        renderMessages();
        pushToast('Removed from saved.', 'success');
      } catch (error) {
        handleApiFailure(error, 'Could not update saved messages.');
      }
    }

    async function togglePin(messageId) {
      if (!messageId || state.view !== 'guild') return;
      var message = findActiveMessage(messageId);
      if (!message) return;
      var pinned = !!message.pinned;
      try {
        if (pinned) {
          await api('/api/messages/' + encodeURIComponent(messageId) + '/pin', { method: 'DELETE' });
          message.pinned = false;
          renderMessages();
          if (state.sidePanel === 'pins') loadPins();
          pushToast('Unpinned message.', 'success');
        } else {
          var result = await api('/api/messages/' + encodeURIComponent(messageId) + '/pin', { method: 'PUT' });
          if (result && result.message) upsertMessage(result.message, false);
          else {
            message.pinned = true;
            renderMessages();
          }
          if (state.sidePanel === 'pins') loadPins();
          pushToast('Pinned message.', 'success');
        }
      } catch (error) {
        handleApiFailure(error, 'Could not update pinned messages.');
      }
    }

    async function unpinFromPanel(messageId) {
      if (!messageId || state.view !== 'guild') return;
      try {
        await api('/api/messages/' + encodeURIComponent(messageId) + '/pin', { method: 'DELETE' });
        var message = findActiveMessage(messageId);
        if (message) message.pinned = false;
        if (Array.isArray(state.pins)) {
          state.pins = state.pins.filter(function (pin) {
            return pin.id !== messageId;
          });
        }
        renderSidePanel();
        renderMessages();
        pushToast('Unpinned message.', 'success');
      } catch (error) {
        handleApiFailure(error, 'Could not update pinned messages.');
      }
    }

    async function togglePollVote(messageId, index) {
      if (!messageId || !isFinite(index)) return;
      var message = findActiveMessage(messageId);
      if (!message || !message.poll) return;
      var myVote = message.poll.myVote;
      var remove = myVote !== null && myVote !== undefined && Number(myVote) === index;
      try {
        var result = await api('/api/messages/' + encodeURIComponent(messageId) + '/poll/vote', {
          method: 'POST',
          body: { optionIndex: index, remove: remove },
        });
        if (result && result.message) {
          upsertMessage(result.message, false);
        } else if (state.activeChannelId) {
          loadMessages(state.activeChannelId);
        }
        renderMessages();
      } catch (error) {
        handleApiFailure(error, 'Could not record the vote.');
      }
    }

    function setReplyTarget(messageId) {
      var message = findActiveMessage(messageId);
      if (!message || state.view !== 'guild') return;
      var author = authorFor(message);
      state.replyTarget = {
        id: message.id,
        authorName: memberLabel(author),
        content: String(message.content || '').slice(0, 90),
      };
      state.reactionPickerFor = null;
      renderMessages();
      renderComposer();
      var input = $('[data-composer-input]');
      if (input) input.focus();
    }

    function cancelReply() {
      state.replyTarget = null;
      renderComposer();
    }

    function scrollToMessage(messageId) {
      if (!messageId || !messageScroll) return false;
      var nodes = messageScroll.querySelectorAll('[data-message-id]');
      var node = null;
      for (var i = 0; i < nodes.length; i += 1) {
        if (nodes[i].getAttribute('data-message-id') === String(messageId)) {
          node = nodes[i];
          break;
        }
      }
      if (!node) return false;
      node.classList.add('highlight');
      if (node.scrollIntoView) node.scrollIntoView({ block: 'center' });
      setTimeout(function () {
        node.classList.remove('highlight');
      }, 1800);
      return true;
    }

    function closeSidePanel() {
      state.sidePanel = null;
      state.threadParentId = null;
      state.threadData = null;
      state.threadError = '';
      state.sidePanelError = '';
      state.reactionPickerFor = null;
      renderChatHeader();
      renderSidePanel();
    }

    function openSidePanel(kind) {
      if (!kind) return;
      if (state.sidePanel === kind && kind !== 'thread') {
        closeSidePanel();
        return;
      }
      if (kind === 'pins' && (state.view !== 'guild' || !state.activeChannelId)) return;
      if (kind === 'search' && state.view !== 'guild' && state.view !== 'dms') return;
      state.sidePanel = kind;
      state.sidePanelError = '';
      state.reactionPickerFor = null;
      if (kind === 'pins') loadPins();
      else if (kind === 'saved') loadSaved();
      else if (kind === 'search') {
        renderChatHeader();
        renderSidePanel();
        if (state.searchQuery) runSearch(state.searchQuery);
        setTimeout(function () {
          var input = $('[data-panel-search-input]');
          if (input) input.focus();
        }, 0);
        return;
      }
      renderChatHeader();
      renderSidePanel();
    }

    function openThread(parentId) {
      if (!parentId || state.view !== 'guild') return;
      if (state.sidePanel === 'thread' && state.threadParentId === parentId) {
        closeSidePanel();
        return;
      }
      state.sidePanel = 'thread';
      state.sidePanelError = '';
      state.threadParentId = parentId;
      state.threadData = null;
      state.threadError = '';
      state.reactionPickerFor = null;
      loadThread(parentId);
      renderChatHeader();
      renderSidePanel();
    }

    async function loadPins() {
      var channelId = state.activeChannelId;
      if (!channelId) return;
      state.pins = null;
      state.sidePanelError = '';
      renderSidePanel();
      try {
        var data = await api('/api/channels/' + encodeURIComponent(channelId) + '/pins');
        if (state.sidePanel !== 'pins' || state.activeChannelId !== channelId) return;
        state.pins = Array.isArray(data.pins) ? data.pins : [];
        renderSidePanel();
      } catch (error) {
        if (error && error.status === 401) {
          window.location.href = '/login';
          return;
        }
        if (state.sidePanel === 'pins' && state.activeChannelId === channelId) {
          state.sidePanelError = (error && error.message) || 'Could not load pinned messages.';
          state.pins = [];
          renderSidePanel();
        }
      }
    }

    async function loadSaved() {
      state.saved = null;
      state.sidePanelError = '';
      renderSidePanel();
      try {
        var data = await api('/api/saved');
        if (state.sidePanel !== 'saved') return;
        state.saved = Array.isArray(data.saved) ? data.saved : [];
        var nextSaved = {};
        state.saved.forEach(function (item) {
          if (item && item.id) nextSaved[item.id] = true;
        });
        state.savedIds = nextSaved;
        renderSidePanel();
        renderMessages();
      } catch (error) {
        if (error && error.status === 401) {
          window.location.href = '/login';
          return;
        }
        if (state.sidePanel === 'saved') {
          state.sidePanelError = (error && error.message) || 'Could not load saved messages.';
          state.saved = [];
          renderSidePanel();
        }
      }
    }

    async function runSearch(query) {
      var text = String(query || '').trim();
      state.searchQuery = text;
      state.searchError = '';
      if (text.length < 2) {
        state.searchResults = null;
        state.searchLoading = false;
        state.searchError = 'Type at least two letters to search.';
        renderSidePanel();
        return;
      }
      state.searchLoading = true;
      state.searchResults = null;
      renderSidePanel();
      try {
        var data = await api('/api/search/messages?q=' + encodeURIComponent(text));
        if (state.sidePanel !== 'search' || state.searchQuery !== text) return;
        state.searchResults = Array.isArray(data.results) ? data.results : [];
        state.searchLoading = false;
        renderSidePanel();
      } catch (error) {
        if (error && error.status === 401) {
          window.location.href = '/login';
          return;
        }
        if (state.sidePanel === 'search' && state.searchQuery === text) {
          state.searchLoading = false;
          state.searchResults = [];
          state.searchError = (error && error.message) || 'Search failed.';
          renderSidePanel();
        }
      }
    }

    async function loadThread(parentId) {
      if (!parentId) return;
      state.threadError = '';
      try {
        var data = await api('/api/messages/' + encodeURIComponent(parentId) + '/replies');
        if (state.sidePanel !== 'thread' || state.threadParentId !== parentId) return;
        if (data.parent && data.parent.author) rememberAuthor(data.parent.author);
        (data.replies || []).forEach(function (reply) {
          if (reply && reply.author) rememberAuthor(reply.author);
        });
        state.threadData = {
          parent: data.parent || null,
          replies: Array.isArray(data.replies) ? data.replies : [],
        };
        state.threadError = '';
        renderSidePanel();
      } catch (error) {
        if (error && error.status === 401) {
          window.location.href = '/login';
          return;
        }
        if (state.sidePanel === 'thread' && state.threadParentId === parentId) {
          state.threadData = { parent: null, replies: [] };
          state.threadError = (error && error.message) || 'Could not load the thread.';
          renderSidePanel();
        }
      }
    }

    async function sendThreadReply(form) {
      if (!form) return;
      var input = form.querySelector('[data-thread-input]');
      if (!input) return;
      var content = input.value.trim();
      if (!content) {
        pushToast('Write a reply first.', 'error');
        return;
      }
      if (state.sidePanel !== 'thread' || !state.threadParentId || !state.activeChannelId) return;
      if (state.flags.canSend === false || guildPostingLocked(activeGuild())) {
        pushToast('You cannot send messages in this channel.', 'error');
        return;
      }
      var parentId = state.threadParentId;
      var channelId = state.activeChannelId;
      var button = form.querySelector('button[type="submit"]');
      if (button) button.disabled = true;
      try {
        var result = await api('/api/channels/' + encodeURIComponent(channelId) + '/messages', {
          method: 'POST',
          body: { content: content, replyTo: parentId },
        });
        input.value = '';
        if (result && result.message) {
          if (result.message.author) rememberAuthor(result.message.author);
          upsertMessage(result.message, false);
        }
        state.threadData = null;
        state.threadError = '';
        renderMessages();
        await loadThread(parentId);
      } catch (error) {
        if (button) button.disabled = false;
        handleApiFailure(error, 'Could not send the reply.');
      }
    }

    function jumpToMessage(messageId, channelId, dmId) {
      if (!messageId) return;
      state.sidePanel = null;
      state.threadParentId = null;
      state.threadData = null;
      state.sidePanelError = '';
      state.pendingJumpId = messageId;
      state.pendingJumpChannel = channelId || null;
      state.pendingJumpDm = dmId || null;
      renderChatHeader();
      renderSidePanel();
      if (dmId) {
        if (findDmEntry(dmId)) openDm(dmId);
        else {
          loadDms().then(function () {
            if (findDmEntry(dmId)) openDm(dmId);
            else {
              state.pendingJumpId = null;
              pushToast('Could not open that direct message.', 'error');
            }
          });
        }
        return;
      }
      if (channelId) {
        selectChannel(channelId);
        return;
      }
      state.pendingJumpId = null;
    }

    function mergeOlderMessages(current, older) {
      var seen = {};
      var combined = [];
      older.concat(current).forEach(function (message) {
        if (!message || !message.id || seen[message.id]) return;
        seen[message.id] = true;
        combined.push(message);
      });
      combined.sort(function (left, right) {
        return Number(left.createdAt || 0) - Number(right.createdAt || 0);
      });
      return combined;
    }

    async function loadOlderUntil(messageId, kind, targetId) {
      var list = kind === 'dm' ? state.dmMessages : state.messages;
      var before = null;
      list.forEach(function (message) {
        var at = Number(message && message.createdAt ? message.createdAt : 0);
        if (at > 0 && (before === null || at < before)) before = at;
      });
      if (before === null) return false;
      for (var page = 0; page < 8; page += 1) {
        var path =
          kind === 'dm'
            ? '/api/dms/' + encodeURIComponent(targetId) + '/messages'
            : '/api/channels/' + encodeURIComponent(targetId) + '/messages';
        var data;
        try {
          data = await api(path + '?limit=50&before=' + encodeURIComponent(String(before)));
        } catch (error) {
          handleApiFailure(error, 'Could not load older messages.');
          return false;
        }
        if (kind === 'dm') {
          if (state.view !== 'dms' || state.activeDmId !== targetId) return false;
        } else if (state.view !== 'guild' || state.activeChannelId !== targetId) {
          return false;
        }
        var older = Array.isArray(data.messages) ? data.messages : [];
        if (!older.length) return false;
        if (kind === 'dm') {
          older.forEach(function (message) {
            if (message && message.author) rememberAuthor(message.author);
          });
          state.dmMessages = mergeOlderMessages(state.dmMessages, older);
          cacheActiveDm();
        } else {
          state.messages = mergeOlderMessages(state.messages, older);
        }
        renderMessages();
        if (scrollToMessage(messageId)) return true;
        if (!data.hasMore) return false;
        var nextBefore = null;
        older.forEach(function (message) {
          var at = Number(message && message.createdAt ? message.createdAt : 0);
          if (at > 0 && (nextBefore === null || at < nextBefore)) nextBefore = at;
        });
        if (nextBefore === null || nextBefore >= before) return false;
        before = nextBefore;
      }
      return false;
    }

    function appendPanelAttachments(row, attachments) {
      if (!Array.isArray(attachments) || !attachments.length) return;
      var wrap = el('div', 'panel-attachments');
      attachments.forEach(function (attachment) {
        if (attachment) wrap.appendChild(attachmentNode(attachment));
      });
      if (wrap.childNodes.length) row.appendChild(wrap);
    }

    function renderSidePanel() {
      var panel = $('[data-side-panel]');
      if (!panel) return;
      panel.textContent = '';
      if (!state.sidePanel) {
        panel.hidden = true;
        return;
      }
      panel.hidden = false;
      var titles = { pins: 'Pinned messages', saved: 'Saved messages', search: 'Search', thread: 'Thread' };
      var head = el('header', 'side-panel-head');
      head.appendChild(el('h3', '', titles[state.sidePanel] || 'Panel'));
      var close = el('button', 'icon-button side-panel-close', '✕');
      close.type = 'button';
      close.title = 'Close panel';
      close.setAttribute('aria-label', 'Close panel');
      close.setAttribute('data-close-panel', '');
      head.appendChild(close);
      panel.appendChild(head);
      var body = el('div', 'side-panel-body');
      panel.appendChild(body);
      var kind = state.sidePanel;
      if (kind === 'pins') {
        if (!activeChannel()) {
          body.appendChild(el('div', 'panel-empty', 'Pick a text channel to see pins.'));
          return;
        }
        if (state.sidePanelError) {
          body.appendChild(el('div', 'panel-error', state.sidePanelError));
          return;
        }
        if (state.pins === null) {
          body.appendChild(el('div', 'panel-empty', 'Loading pins…'));
          return;
        }
        if (!state.pins.length) {
          body.appendChild(el('div', 'panel-empty', 'No pinned messages in this channel yet.'));
          return;
        }
        body.appendChild(el('div', 'panel-sub', 'Pinned in #' + ((activeChannel() && activeChannel().name) || 'channel')));
        state.pins.forEach(function (pin) {
          var row = el('div', 'panel-item');
          var meta = el('div', 'panel-item-meta');
          var author = el('span', 'panel-item-author', pin.authorName || 'Someone');
          if (pin.authorColor) author.style.color = safeColor(pin.authorColor);
          meta.appendChild(author);
          var ts = formatTime(pin.pinnedAt || pin.createdAt);
          if (ts) meta.appendChild(el('span', 'timestamp', ts));
          row.appendChild(meta);
          row.appendChild(el('div', 'panel-item-content', pin.content || '(no text)'));
          var pinAttachments = Array.isArray(pin.attachments) ? pin.attachments.slice() : [];
          if (!pinAttachments.length && pin.mediaUrl) {
            pinAttachments.push({
              url: pin.mediaUrl,
              name: pin.mediaName || 'Attachment',
              mime: pin.mediaType || '',
              type: pin.mediaType || '',
              size: pin.mediaSize || 0,
            });
          }
          appendPanelAttachments(row, pinAttachments);
          var actions = el('div', 'panel-item-actions');
          var jump = el('button', 'button ghost small', 'Jump');
          jump.type = 'button';
          jump.setAttribute('data-jump-message-id', pin.id);
          jump.setAttribute('data-jump-channel', pin.channelId || state.activeChannelId || '');
          actions.appendChild(jump);
          if (state.flags.canPin === true) {
            var unpin = el('button', 'button ghost small', 'Unpin');
            unpin.type = 'button';
            unpin.setAttribute('data-unpin-pin', pin.id);
            actions.appendChild(unpin);
          }
          row.appendChild(actions);
          body.appendChild(row);
        });
        return;
      }
      if (kind === 'saved') {
        if (state.sidePanelError) {
          body.appendChild(el('div', 'panel-error', state.sidePanelError));
          return;
        }
        if (state.saved === null) {
          body.appendChild(el('div', 'panel-empty', 'Loading saved messages…'));
          return;
        }
        if (!state.saved.length) {
          body.appendChild(el('div', 'panel-empty', 'No saved messages yet. Use Save on any message.'));
          return;
        }
        state.saved.forEach(function (item) {
          var row = el('div', 'panel-item');
          var meta = el('div', 'panel-item-meta');
          meta.appendChild(el('span', 'panel-item-author', item.authorName || 'Someone'));
          var where = item.dmId
            ? item.dmName || 'Direct message'
            : (item.guildName ? item.guildName + ' · ' : '') + '#' + (item.channelName || 'channel');
          meta.appendChild(el('span', 'panel-item-place', where));
          row.appendChild(meta);
          row.appendChild(el('div', 'panel-item-content', item.content || '(no text)'));
          appendPanelAttachments(row, item.attachments);
          var ts = formatTime(item.createdAt);
          if (ts) row.appendChild(el('div', 'panel-item-time', ts));
          var actions = el('div', 'panel-item-actions');
          var jump = el('button', 'button ghost small', 'Jump');
          jump.type = 'button';
          jump.setAttribute('data-jump-message-id', item.id);
          jump.setAttribute('data-jump-channel', item.channelId || '');
          jump.setAttribute('data-jump-dm', item.dmId || '');
          actions.appendChild(jump);
          var remove = el('button', 'button ghost small', 'Remove');
          remove.type = 'button';
          remove.setAttribute('data-unsave-message', item.id);
          remove.setAttribute('data-unsave-dm', item.dmId ? '1' : '0');
          actions.appendChild(remove);
          row.appendChild(actions);
          body.appendChild(row);
        });
        return;
      }
      if (kind === 'search') {
        var searchForm = el('form', 'panel-search');
        searchForm.setAttribute('data-panel-search-form', '');
        var searchInput = el('input');
        searchInput.type = 'search';
        searchInput.placeholder = 'Search messages';
        searchInput.maxLength = 100;
        searchInput.setAttribute('aria-label', 'Search messages');
        searchInput.setAttribute('data-panel-search-input', '');
        searchInput.value = state.searchQuery || '';
        var searchSubmit = el('button', 'button small', 'Go');
        searchSubmit.type = 'submit';
        searchForm.appendChild(searchInput);
        searchForm.appendChild(searchSubmit);
        body.appendChild(searchForm);
        if (state.searchLoading) {
          body.appendChild(el('div', 'panel-empty', 'Searching…'));
          return;
        }
        if (state.searchError) {
          body.appendChild(el('div', 'panel-error', state.searchError));
          return;
        }
        if (state.searchResults === null) {
          body.appendChild(el('div', 'panel-empty', 'Search channels and direct messages.'));
          return;
        }
        if (!state.searchResults.length) {
          body.appendChild(el('div', 'panel-empty', 'No messages matched “' + (state.searchQuery || '') + '”.'));
          return;
        }
        state.searchResults.forEach(function (result) {
          var row = el('div', 'panel-item');
          var meta = el('div', 'panel-item-meta');
          var resultAuthor = result.author || {};
          meta.appendChild(
            el('span', 'panel-item-author', resultAuthor.displayName || resultAuthor.username || 'Someone'),
          );
          var where = result.dmId
            ? 'Direct message'
            : (result.guildName ? result.guildName + ' · ' : '') + '#' + (result.channelName || 'channel');
          meta.appendChild(el('span', 'panel-item-place', where));
          row.appendChild(meta);
          row.appendChild(el('div', 'panel-item-content', result.content || '(no text)'));
          var ts = formatTime(result.createdAt);
          if (ts) row.appendChild(el('div', 'panel-item-time', ts));
          var actions = el('div', 'panel-item-actions');
          var jump = el('button', 'button ghost small', 'Jump');
          jump.type = 'button';
          jump.setAttribute('data-jump-message-id', result.id);
          jump.setAttribute('data-jump-channel', result.channelId || '');
          jump.setAttribute('data-jump-dm', result.dmId || '');
          actions.appendChild(jump);
          row.appendChild(actions);
          body.appendChild(row);
        });
        return;
      }
      if (kind === 'thread') {
        if (state.threadError) {
          body.appendChild(el('div', 'panel-error', state.threadError));
          return;
        }
        if (!state.threadData) {
          body.appendChild(el('div', 'panel-empty', 'Loading thread…'));
          return;
        }
        var parentId = state.threadParentId;
        var parent = findActiveMessage(parentId) || state.threadData.parent || null;
        if (parent) body.appendChild(messageNode(parent, true));
        var replies = [];
        var seen = {};
        var addReply = function (item) {
          if (item && item.id && !seen[item.id]) {
            seen[item.id] = true;
            replies.push(item);
          }
        };
        (state.threadData.replies || []).forEach(addReply);
        state.messages.forEach(function (message) {
          if (message && message.replyTo && message.replyTo.id === parentId) addReply(message);
        });
        body.appendChild(el('div', 'panel-sub', replies.length + ' repl' + (replies.length === 1 ? 'y' : 'ies')));
        if (!replies.length) body.appendChild(el('div', 'panel-empty', 'No replies yet. Start the thread.'));
        replies.forEach(function (reply) {
          body.appendChild(messageNode(reply, true));
        });
        if (state.flags.canSend === false) {
          body.appendChild(el('div', 'panel-empty', 'You cannot send messages in this channel.'));
          return;
        }
        var threadForm = el('form', 'thread-composer');
        threadForm.setAttribute('data-thread-form', '');
        var threadInput = el('textarea');
        threadInput.rows = 2;
        threadInput.maxLength = 4000;
        threadInput.placeholder = 'Reply in thread';
        threadInput.setAttribute('aria-label', 'Reply in thread');
        threadInput.setAttribute('data-thread-input', '');
        var threadSend = el('button', 'button small', 'Reply');
        threadSend.type = 'submit';
        threadForm.appendChild(threadInput);
        threadForm.appendChild(threadSend);
        panel.appendChild(threadForm);
      }
    }

    function refreshMessagePanels() {
      if (state.sidePanel !== 'thread') return;
      var draftInput = $('[data-thread-input]');
      var draft = draftInput ? draftInput.value : '';
      var hadFocus = draftInput && document.activeElement === draftInput;
      renderSidePanel();
      if (!draft) return;
      var nextInput = $('[data-thread-input]');
      if (!nextInput) return;
      nextInput.value = draft;
      if (hadFocus) {
        nextInput.focus();
        try {
          nextInput.setSelectionRange(draft.length, draft.length);
        } catch (error) {
          /* selection is optional */
        }
      }
    }

    function renderAll() {
      syncOnboardingGate(false);
      renderGuildRail();
      renderChannels();
      renderChatHeader();
      renderMessages();
      renderMembers();
      renderUser();
      renderComposer();
      renderChatLockBanner();
      renderOnboardingGate();
      syncWelcomeScreen();
      renderWelcomeScreen();
      renderUploads();
      renderSidePanel();
      renderVoicePanel();
      renderCallBanner();
    }

    function welcomeStorageKey(guildId, userId) {
      return 'cove.welcome.' + guildId + '.' + userId;
    }

    function syncWelcomeScreen() {
      var screen = state.welcomeScreen;
      var guild = state.view === 'guild' ? activeGuild() : null;
      var guildId = (guild && guild.id) || null;
      var userId = (state.user && state.user.id) || null;
      if (screen.guildId === guildId && screen.userId === userId) return;
      screen.guildId = guildId || null;
      screen.userId = userId || null;
      screen.data = null;
      screen.request += 1;
      screen.dismissed = false;
      if (!guildId || !userId) return;
      var key = welcomeStorageKey(guildId, userId);
      screen.dismissed = Boolean(screen.dismissedHere[key]);
      try {
        screen.dismissed = screen.dismissed || window.localStorage.getItem(key) === '1';
      } catch (error) {
        /* storage is optional */
      }
      if (!screen.dismissed) loadWelcomeScreen(guildId, userId);
    }

    async function loadWelcomeScreen(guildId, userId) {
      var screen = state.welcomeScreen;
      if (!guildId || !userId || screen.guildId !== guildId || screen.userId !== userId || screen.dismissed) return;
      var request = ++screen.request;
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/welcome');
        if (screen.request !== request || screen.guildId !== guildId || screen.userId !== userId) return;
        screen.data = data;
      } catch (error) {
        if (screen.request !== request || screen.guildId !== guildId || screen.userId !== userId) return;
        screen.data = null;
      }
      renderWelcomeScreen();
    }

    function dismissWelcomeScreen() {
      var screen = state.welcomeScreen;
      if (!screen.guildId || !screen.userId) return;
      var key = welcomeStorageKey(screen.guildId, screen.userId);
      screen.dismissed = true;
      screen.dismissedHere[key] = true;
      try {
        window.localStorage.setItem(key, '1');
      } catch (error) {
        /* keep this dismissal until the page closes */
      }
      renderWelcomeScreen();
      var input = $('[data-composer-input]');
      if (input && !input.disabled) input.focus();
    }

    function renderWelcomeScreen() {
      var overlay = $('[data-welcome-modal]');
      var panel = overlay && $('[data-welcome-dialog]', overlay);
      if (!panel) return;
      var screen = state.welcomeScreen;
      var guild = state.view === 'guild' ? activeGuild() : null;
      var data = screen.data;
      var blocked = Boolean($('[data-onboarding-gate]:not([hidden]), [data-settings-modal]:not([hidden]), [data-server-settings-modal]:not([hidden]), [data-guild-modal]:not([hidden]), [data-inbox-modal]:not([hidden]), [data-forward-modal]:not([hidden]), [data-report-modal]:not([hidden]), [data-image-viewer]'));
      var show = Boolean(guild && guild.id === screen.guildId && data && data.enabled && !screen.dismissed && !blocked);
      var wasVisible = !overlay.hidden;
      overlay.hidden = !show;
      if (!show) return;
      var focusedDialog = document.activeElement === panel;
      var focusedChannel = document.activeElement && document.activeElement.getAttribute('data-welcome-channel');
      var focusedContinue = document.activeElement && document.activeElement.hasAttribute('data-welcome-continue');
      panel.textContent = '';
      panel.setAttribute('aria-label', 'Welcome screen for ' + (guild.name || 'server'));
      panel.appendChild(el('p', 'welcome-eyebrow', 'Welcome'));
      panel.appendChild(el('h2', 'welcome-title', 'Welcome to ' + (guild.name || 'the server')));
      if (data.description) panel.appendChild(el('p', 'welcome-description', data.description));
      var channels = Array.isArray(data.channels) ? data.channels : [];
      if (channels.length) {
        panel.appendChild(el('h3', 'welcome-heading', 'Start here'));
        var list = el('div', 'welcome-channels');
        channels.forEach(function (channel) {
          if (!channel || !channel.id) return;
          var link = el('a', 'welcome-channel');
          link.href = '/app?channel=' + encodeURIComponent(channel.id);
          link.setAttribute('data-welcome-channel', channel.id);
          link.appendChild(el('span', 'welcome-channel-icon', channelIcon(channel.type)));
          var text = el('span', 'welcome-channel-text');
          text.appendChild(el('strong', '', channel.name || 'Channel'));
          if (channel.description) text.appendChild(el('span', 'welcome-channel-description', channel.description));
          link.appendChild(text);
          link.addEventListener('click', function (event) {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            var found = findChannel(channel.id);
            if (!found || found.guild.id !== guild.id) return;
            event.preventDefault();
            dismissWelcomeScreen();
            selectChannel(channel.id);
          });
          list.appendChild(link);
        });
        panel.appendChild(list);
      }
      var actions = el('div', 'welcome-actions');
      var close = el('button', 'button', 'Continue to server');
      close.type = 'button';
      close.setAttribute('data-welcome-continue', '');
      close.addEventListener('click', dismissWelcomeScreen);
      actions.appendChild(close);
      panel.appendChild(actions);
      if (focusedChannel) {
        var next = $all('[data-welcome-channel]', panel).find(function (node) {
          return node.getAttribute('data-welcome-channel') === focusedChannel;
        });
        if (next) next.focus();
        else panel.focus();
      } else if (focusedContinue) {
        close.focus();
      } else if (focusedDialog || !wasVisible) {
        panel.focus();
      }
    }

    function renderChatLockBanner() {
      var banner = $('[data-chat-lock-banner]');
      if (!banner) return;
      banner.textContent = '';
      var guild = state.view === 'guild' ? activeGuild() : null;
      if (!guild) {
        banner.hidden = true;
        return;
      }
      var member = ownGuildMember(guild);
      var pending = Boolean(guild.reviewPending);
      var timedOut = memberTimeoutActive(member);
      state.chatLockClock = Boolean(guild.screeningRequired || timedOut);
      if (!guild.screeningRequired && !timedOut) {
        banner.hidden = true;
        return;
      }
      banner.hidden = false;
      var copy = el('span', 'chat-lock-copy');
      if (guild.screeningRequired) {
        copy.textContent = pending
          ? 'Your join request is waiting for approval from the moderators.'
          : 'Read and accept the server rules before you post or join voice.';
      } else {
        copy.textContent =
          'You are timed out in this server until ' + formatTime(member.timeoutUntil) + '. You can read, but not post or join voice.';
      }
      banner.appendChild(copy);
      if (guild.screeningRequired) {
        var openButton = el('button', 'button small', pending ? 'View status' : 'View rules');
        openButton.type = 'button';
        openButton.setAttribute('data-chat-lock-open', '');
        openButton.addEventListener('click', openOnboardingGate);
        banner.appendChild(openButton);
      }
    }

    function syncOnboardingGate(reload) {
      var gate = state.onboardingGate;
      var guild = state.view === 'guild' ? activeGuild() : null;
      var required = Boolean(guild && guild.screeningRequired);
      if (!required) {
        gate.open = false;
        gate.guildId = null;
        gate.lastRequired = false;
        gate.data = null;
        gate.dataGuildId = null;
        gate.loading = false;
        gate.error = '';
        gate.busy = false;
        gate.answers = {};
        return;
      }
      if (gate.guildId !== guild.id || !gate.lastRequired) {
        if (gate.guildId !== guild.id) {
          gate.data = null;
          gate.dataGuildId = null;
          gate.loading = false;
          gate.answers = {};
        }
        gate.guildId = guild.id;
        gate.lastRequired = true;
        gate.open = true;
        gate.error = '';
      }
      if (gate.open && !gate.loading && (gate.dataGuildId !== guild.id || reload)) {
        loadOnboardingGate(guild.id);
      }
    }

    async function loadOnboardingGate(guildId) {
      var gate = state.onboardingGate;
      if (gate.guildId !== guildId) return;
      gate.loading = true;
      gate.error = '';
      renderOnboardingGate();
      try {
        var data = await api('/api/guilds/' + encodeURIComponent(guildId) + '/onboarding');
        if (gate.guildId !== guildId || !onboardingGateRequired()) return;
        gate.data = data || {};
        gate.dataGuildId = guildId;
        gate.answers = {};
        var questions = Array.isArray(gate.data.questions) ? gate.data.questions : [];
        var saved = gate.data.answers && typeof gate.data.answers === 'object' ? gate.data.answers : {};
        questions.forEach(function (question) {
          if (question && saved[question.id] !== undefined && saved[question.id] !== null) {
            gate.answers[question.id] = Number(saved[question.id]);
          }
        });
        gate.loading = false;
      } catch (error) {
        if (gate.guildId !== guildId) return;
        gate.loading = false;
        gate.data = null;
        gate.dataGuildId = null;
        gate.error = error.message || 'Could not load server onboarding.';
      }
      renderOnboardingGate();
      renderChatLockBanner();
    }

    function onboardingGateRequired() {
      var guild = state.view === 'guild' ? activeGuild() : null;
      return Boolean(guild && guild.screeningRequired);
    }

    function closeOnboardingGate() {
      state.onboardingGate.open = false;
      renderOnboardingGate();
      renderWelcomeScreen();
    }

    function openOnboardingGate() {
      var guild = state.view === 'guild' ? activeGuild() : null;
      if (!guild || !guild.screeningRequired) return;
      var gate = state.onboardingGate;
      gate.guildId = guild.id;
      gate.lastRequired = true;
      gate.open = true;
      if (!gate.data || gate.dataGuildId !== guild.id) {
        if (!gate.loading) loadOnboardingGate(guild.id);
      }
      renderOnboardingGate();
    }

    async function acceptOnboardingRules() {
      var guild = state.view === 'guild' ? activeGuild() : null;
      var gate = state.onboardingGate;
      if (!guild || !gate.data || gate.busy) return;
      var data = gate.data;
      var questions = Array.isArray(data.questions) ? data.questions : [];
      var answers = [];
      for (var i = 0; i < questions.length; i += 1) {
        var choice = gate.answers[questions[i].id];
        if (choice === undefined || choice === null) return;
        answers.push({ questionId: questions[i].id, optionIndex: Number(choice) });
      }
      gate.busy = true;
      gate.error = '';
      renderOnboardingGate();
      try {
        var result = await api(
          '/api/guilds/' + encodeURIComponent(guild.id) + '/onboarding/accept',
          { method: 'POST', body: { answers: answers } },
        );
        if (state.onboardingGate.guildId !== guild.id) return;
        gate.busy = false;
        if (result && result.pending) {
          guild.reviewPending = true;
          gate.data = Object.assign({}, data, { accepted: false, pending: true });
          renderAll();
          pushToast('Join request sent. A moderator will review your answers.', 'success');
          return;
        }
        guild.screeningRequired = false;
        guild.reviewPending = false;
        gate.open = false;
        gate.lastRequired = false;
        gate.data = null;
        gate.dataGuildId = null;
        gate.answers = {};
        renderAll();
        pushToast('Rules accepted. You can post now.', 'success');
        var channel = activeChannel();
        if (state.view === 'guild' && state.activeChannelId && channel && (channel.type === 'text' || channel.type === 'forum')) {
          loadMessages(state.activeChannelId);
        }
      } catch (error) {
        gate.busy = false;
        gate.error = error.message || 'Could not send your answers.';
        renderOnboardingGate();
      }
    }

    function focusOnboardingPanel(panel) {
      if (panel.contains(document.activeElement)) return;
      try {
        panel.focus({ preventScroll: true });
      } catch (error) {
        panel.focus();
      }
    }

    function renderOnboardingGate() {
      var overlay = $('[data-onboarding-gate]');
      if (!overlay) return;
      var panel = $('[data-onboarding-gate-dialog]', overlay);
      if (!panel) return;
      var gate = state.onboardingGate;
      var guild = state.view === 'guild' ? activeGuild() : null;
      var show = Boolean(guild && guild.screeningRequired && gate.open);
      overlay.hidden = !show;
      panel.textContent = '';
      if (!show || !guild) return;
      panel.setAttribute('aria-label', 'Server onboarding for ' + (guild.name || 'server'));
      panel.tabIndex = -1;
      var data = gate.data && gate.dataGuildId === guild.id ? gate.data : null;
      var pending = Boolean(guild.reviewPending) || Boolean(data && data.pending && !data.accepted);
      var head = el('div', 'onboarding-gate-head');
      var heading = el('div', '');
      heading.appendChild(
        el('div', 'onboarding-eyebrow', (guild.name || 'Server') + ' · ' + (pending ? 'Membership review' : 'Server onboarding')),
      );
      var title = el('h2', '', pending ? 'Waiting for approval' : 'Welcome to ' + (guild.name || 'the server'));
      title.setAttribute('data-onboarding-gate-title', '');
      heading.appendChild(title);
      head.appendChild(heading);
      var closeX = el('button', 'icon-button', '✕');
      closeX.type = 'button';
      closeX.setAttribute('aria-label', 'Close onboarding');
      closeX.setAttribute('data-onboarding-close', '');
      closeX.addEventListener('click', closeOnboardingGate);
      head.appendChild(closeX);
      panel.appendChild(head);
      if (pending) {
        var pendingBox = el('div', 'onboarding-gate-pending');
        pendingBox.setAttribute('data-onboarding-pending', '');
        pendingBox.appendChild(
          el(
            'p',
            'onboarding-gate-copy',
            'Your answers went to the moderators of ' + (guild.name || 'this server') + '. You can read channels while you wait.',
          ),
        );
        panel.appendChild(pendingBox);
        var closeButton = el('button', 'button', 'Close');
        closeButton.type = 'button';
        closeButton.setAttribute('data-onboarding-dismiss', '');
        closeButton.addEventListener('click', closeOnboardingGate);
        panel.appendChild(el('div', 'onboarding-gate-actions', '')).appendChild(closeButton);
        focusOnboardingPanel(panel);
        return;
      }
      panel.appendChild(
        el(
          'p',
          'onboarding-gate-copy',
          'Read the rules and answer the questions. Then accept the rules to join the conversation.',
        ),
      );
      if (data) {
        var rules = Array.isArray(data.rules) ? data.rules : [];
        var questions = Array.isArray(data.questions) ? data.questions : [];
        var body = el('div', 'onboarding-gate-body');
        if (rules.length) {
          body.appendChild(el('h3', 'server-settings-heading', 'Server rules'));
          var list = el('ol', 'onboarding-rule-list');
          rules.forEach(function (rule) {
            var item = el('li', 'onboarding-rule');
            item.setAttribute('data-onboarding-rule', rule.id || '');
            item.appendChild(el('strong', '', rule.title || 'Rule'));
            if (rule.description) item.appendChild(el('span', 'onboarding-rule-text', rule.description));
            list.appendChild(item);
          });
          body.appendChild(list);
        }
        if (questions.length) {
          body.appendChild(el('h3', 'server-settings-heading', 'Join questions'));
          questions.forEach(function (question, questionIndex) {
            var fieldset = el('fieldset', 'onboarding-question');
            fieldset.setAttribute('data-onboarding-question', question.id || '');
            fieldset.appendChild(el('legend', '', question.prompt || 'Question ' + (questionIndex + 1)));
            var options = Array.isArray(question.options) ? question.options : [];
            options.forEach(function (option, optionIndex) {
              var label = el('label', 'onboarding-option');
              var radio = document.createElement('input');
              radio.type = 'radio';
              radio.name = 'onboarding-answer-' + questionIndex;
              radio.value = String(optionIndex);
              radio.setAttribute('data-onboarding-answer', (question.id || '') + ':' + optionIndex);
              radio.checked = Number(gate.answers[question.id]) === optionIndex;
              radio.addEventListener('change', function () {
                if (!radio.checked) return;
                gate.answers[question.id] = optionIndex;
                refreshAcceptState();
              });
              label.appendChild(radio);
              label.appendChild(document.createTextNode(' ' + String(option || '')));
              fieldset.appendChild(label);
            });
            body.appendChild(fieldset);
          });
        }
        if (!rules.length) {
          body.appendChild(el('div', 'server-settings-empty', 'This server has no rules to accept yet.'));
        }
        panel.appendChild(body);
      } else if (gate.loading) {
        panel.appendChild(el('div', 'server-settings-loading', 'Loading server rules…'));
      }
      if (gate.error) {
        var errorBox = el('div', 'auth-alert error onboarding-gate-error', gate.error);
        errorBox.setAttribute('role', 'alert');
        errorBox.setAttribute('data-onboarding-gate-error', '');
        panel.appendChild(errorBox);
      }
      var actions = el('div', 'onboarding-gate-actions');
      var dismiss = el('button', 'button ghost', 'Not now');
      dismiss.type = 'button';
      dismiss.setAttribute('data-onboarding-dismiss', '');
      dismiss.addEventListener('click', closeOnboardingGate);
      actions.appendChild(dismiss);
      var retry = null;
      if (!data && !gate.loading && gate.error) {
        retry = el('button', 'button ghost', 'Try again');
        retry.type = 'button';
        retry.setAttribute('data-onboarding-retry', '');
        retry.addEventListener('click', function () {
          loadOnboardingGate(guild.id);
        });
        actions.appendChild(retry);
      }
      var acceptButton = el('button', 'button', gate.busy ? 'Sending…' : 'Accept rules');
      acceptButton.type = 'button';
      acceptButton.setAttribute('data-onboarding-accept', '');
      function refreshAcceptState() {
        var ready = false;
        if (data) {
          var rules = Array.isArray(data.rules) ? data.rules : [];
          var questions = Array.isArray(data.questions) ? data.questions : [];
          ready = rules.length > 0;
          questions.forEach(function (question) {
            var choice = gate.answers[question.id];
            var options = Array.isArray(question.options) ? question.options : [];
            var value = Number(choice);
            if (choice === undefined || choice === null || !Number.isFinite(value) || value < 0 || value >= options.length) {
              ready = false;
            }
          });
        }
        acceptButton.disabled = Boolean(gate.busy || !ready);
      }
      acceptButton.addEventListener('click', function () {
        acceptOnboardingRules();
      });
      actions.appendChild(acceptButton);
      panel.appendChild(actions);
      refreshAcceptState();
      focusOnboardingPanel(panel);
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
        if (state.pendingJumpId && state.pendingJumpChannel === channelId) {
          var pendingChannelJump = state.pendingJumpId;
          state.pendingJumpId = null;
          state.pendingJumpChannel = null;
          state.pendingJumpDm = null;
          if (!scrollToMessage(pendingChannelJump)) {
            if (page.hasMore) {
              loadOlderUntil(pendingChannelJump, 'channel', channelId).then(function (found) {
                if (!found) {
                  pushToast('That message is older than the loaded history.', 'error');
                  scrollToBottom();
                }
              });
            } else {
              pushToast('That message is not in the loaded history.', 'error');
              scrollToBottom();
            }
          }
        } else {
          scrollToBottom();
        }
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
          var previousMessage = state.messages[index];
          var merged = {};
          Object.keys(previousMessage).forEach(function (key) {
            merged[key] = previousMessage[key];
          });
          Object.keys(message).forEach(function (key) {
            merged[key] = message[key];
          });
          if (merged.poll && previousMessage.poll) {
            merged.poll = mergePollState(previousMessage.poll, merged.poll);
          }
          state.messages[index] = merged;
        } else {
          state.messages.push(message);
          if (message.replyTo && message.replyTo.id) {
            for (var replyIndex = 0; replyIndex < state.messages.length; replyIndex += 1) {
              var parentMessage = state.messages[replyIndex];
              if (parentMessage && parentMessage.id === message.replyTo.id) {
                parentMessage.replyCount = Number(parentMessage.replyCount || 0) + 1;
                break;
              }
            }
          }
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
      var pathGuild = window.location.pathname.match(/^\/g\/([^/]+)(?:\/([^/]+))?\/?$/);
      var wantedChannel = params.get('channel') || (pathGuild && pathGuild[2] ? decodeURIComponent(pathGuild[2]) : '');
      var wantedGuild = params.get('guild') || (pathGuild && pathGuild[1] ? decodeURIComponent(pathGuild[1]) : '');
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
      if (state.pendingJumpChannel && state.pendingJumpChannel !== channelId) {
        state.pendingJumpId = null;
        state.pendingJumpChannel = null;
        state.pendingJumpDm = null;
      }
      state.activeGuildId = found.guild.id;
      state.activeChannelId = channelId;
      state.replyTarget = null;
      state.reactionPickerFor = null;
      if (state.sidePanel === 'pins' || state.sidePanel === 'thread') {
        state.sidePanel = null;
        state.threadParentId = null;
        state.threadData = null;
      }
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

    function serverSettingsDraftKey(node, seen) {
      var type = node.type || node.tagName.toLowerCase();
      var parts = [];
      var attributes = node.attributes || [];
      for (var i = 0; i < attributes.length; i += 1) {
        var attr = attributes[i];
        if (attr.name.indexOf('data-') === 0) parts.push(attr.name + '=' + attr.value);
      }
      var key = node.tagName + ':' + type + ':' + parts.sort().join('|');
      seen[key] = (seen[key] || 0) + 1;
      return key + '#' + seen[key];
    }

    function captureServerSettingsDraft() {
      var modal = $('[data-server-settings-modal]');
      var panel = modal && $('[data-server-settings-panel]', modal);
      if (!panel) return null;
      var draft = { fields: {}, eventId: null };
      var eventForm = $('[data-event-form]', panel);
      if (eventForm) draft.eventId = eventForm.getAttribute('data-event-id') || '';
      var seen = {};
      $all('input, textarea, select', panel).forEach(function (node) {
        if (node.type === 'file' || node.type === 'hidden') return;
        var checkable = node.type === 'checkbox' || node.type === 'radio';
        draft.fields[serverSettingsDraftKey(node, seen)] = {
          value: checkable ? '' : node.value,
          checked: Boolean(node.checked),
        };
      });
      return draft;
    }

    function restoreServerSettingsDraft(draft) {
      if (!draft) return;
      var modal = $('[data-server-settings-modal]');
      var panel = modal && $('[data-server-settings-panel]', modal);
      if (!panel) return;
      var seen = {};
      $all('input, textarea, select', panel).forEach(function (node) {
        if (node.type === 'file' || node.type === 'hidden') return;
        var saved = draft.fields[serverSettingsDraftKey(node, seen)];
        if (!saved) return;
        if (node.type === 'checkbox' || node.type === 'radio') node.checked = saved.checked;
        else node.value = saved.value;
      });
      var eventForm = $('[data-event-form]', panel);
      if (eventForm && draft.eventId) {
        eventForm.setAttribute('data-event-id', draft.eventId);
        var save = $('[data-event-save]', eventForm);
        if (save) save.textContent = 'Save event';
        var cancel = $('[data-event-cancel]', eventForm);
        if (cancel) cancel.hidden = false;
      }
      var channelBoxes = $all('[data-welcome-channel]', panel);
      if (channelBoxes.length) {
        var checkedCount = channelBoxes.filter(function (box) {
          return box.checked;
        }).length;
        channelBoxes.forEach(function (box) {
          var note = $('[data-welcome-channel-description="' + box.getAttribute('data-welcome-channel') + '"]', panel);
          if (note) note.disabled = !box.checked;
          box.disabled = !box.checked && checkedCount >= 8;
        });
      }
    }

    async function reloadOpenServerSettingsTab(guildId, eventType, preserveDraft) {
      if (!serverSettingsModalOpen()) return;
      var guild = activeGuild();
      if (!guild || guild.id !== guildId) return;
      var tab = state.serverSettingsTab;
      var eventTabs = {
        'guild:emojis': ['emoji'],
        'guild:stickers': ['stickers'],
        'guild:sounds': ['soundboard'],
        'guild:welcome': ['welcome'],
        'guild:events': ['events'],
        'guild:review': ['onboarding'],
        'guild:screening': ['onboarding'],
        'guild:review-result': ['onboarding'],
        'guild:members': ['overview', 'roles', 'members', 'bans', 'audit'],
        'guild:update': ['overview', 'roles', 'members', 'bans', 'audit'],
      };
      if (eventType && eventTabs[eventType] && eventTabs[eventType].indexOf(tab) === -1) return;
      var draft = preserveDraft ? captureServerSettingsDraft() : null;
      try {
        if (tab === 'roles' && state.serverSettingsRoles !== null) await loadServerSettingsRoles();
        else if (tab === 'emoji' && state.serverSettingsEmojis !== null) await loadServerSettingsEmojis();
        else if (tab === 'stickers' && state.serverSettingsStickers !== null) await loadServerSettingsStickers();
        else if (tab === 'soundboard' && state.serverSettingsSounds !== null) await loadServerSettingsSounds();
        else if (tab === 'onboarding' && state.serverSettingsOnboarding !== null) {
          await loadServerSettingsOnboarding();
          await loadServerSettingsReview();
        } else if (tab === 'welcome' && state.serverSettingsWelcome !== null) await loadServerSettingsWelcome();
        else if (tab === 'webhooks' && state.serverSettingsWebhooks !== null) await loadServerSettingsWebhooks();
        else if (tab === 'events' && state.serverSettingsEvents !== null) await loadServerSettingsEvents();
        else if (tab === 'bans' && state.serverSettingsBans !== null) await loadServerSettingsBans();
        else if (tab === 'audit' && state.serverSettingsAudit !== null) await loadServerSettingsAudit();
        else if (tab === 'invites' && state.serverSettingsInvites !== null) await loadServerSettingsInvites();
        else renderServerSettings();
      } finally {
        if (draft) restoreServerSettingsDraft(draft);
      }
    }

    function refreshGuildFromServer(guildId, eventType, preserveDraft) {
      if (!guildId) return Promise.resolve();
      var expectedGuild = state.guilds.find(function (guild) { return guild && guild.id === guildId; });
      if (!expectedGuild) return Promise.resolve();
      if (state.guildRefreshPending[guildId]) {
        if (!eventType) return state.guildRefreshPending[guildId];
        return state.guildRefreshPending[guildId].then(function () {
          return refreshGuildFromServer(guildId, eventType, preserveDraft);
        });
      }
      var task = api('/api/bootstrap')
        .then(function (data) {
          var guild = (data.guilds || []).find(function (entry) {
            return entry && entry.id === guildId;
          });
          if (!guild || state.guilds.indexOf(expectedGuild) === -1) return;
          var previous = null;
          for (var gi = 0; gi < state.guilds.length; gi += 1) {
            if (state.guilds[gi] && state.guilds[gi].id === guildId) {
              previous = state.guilds[gi];
              break;
            }
          }
          var wasScreening = Boolean(previous && previous.screeningRequired);
          var wasTimedOut = memberTimeoutActive(ownGuildMember(previous));
          adoptGuild(guild);
          if (state.view === 'guild' && state.activeGuildId === guildId) {
            renderAll();
            var unlocked = (wasScreening && !guild.screeningRequired) || (wasTimedOut && !memberTimeoutActive(ownGuildMember(guild)));
            var currentChannel = activeChannel();
            if (unlocked && currentChannel && (currentChannel.type === 'text' || currentChannel.type === 'forum') && state.activeChannelId) {
              loadMessages(state.activeChannelId);
            }
          } else {
            renderGuildRail();
          }
          return reloadOpenServerSettingsTab(guildId, eventType, preserveDraft);
        })
        .catch(function () {
          /* a refresh can fail while offline; the next event retries */
        })
        .then(function () {
          delete state.guildRefreshPending[guildId];
        });
      state.guildRefreshPending[guildId] = task;
      return task;
    }

    function handleSocketEvent(data) {
      if (!data || typeof data !== 'object') return;
      if (data.type === 'guild:join') {
        if (data.guild && data.guild.id) {
          adoptGuild(data.guild);
          renderAll();
          if (serverSettingsModalOpen()) {
            var joinTab = state.serverSettingsTab;
            if (['overview', 'roles', 'members', 'bans', 'audit'].indexOf(joinTab) !== -1) {
              renderServerSettings();
              reloadOpenServerSettingsTab(data.guild.id, 'guild:members', true);
            }
          }
        }
        return;
      }
      if (data.type === 'guild:screening') {
        state.onboardingGate.data = null;
        state.onboardingGate.dataGuildId = null;
        state.onboardingGate.loading = false;
        refreshGuildFromServer(data.guildId, data.type, true);
        return;
      }
      if (data.type === 'guild:review-result') {
        var reviewName = data.guildName || 'the server';
        pushToast(
          data.approved
            ? 'Your request to join ' + reviewName + ' was approved.'
            : 'Your request to join ' + reviewName + ' was declined.',
          data.approved ? 'success' : 'error',
        );
        state.onboardingGate.data = null;
        state.onboardingGate.dataGuildId = null;
        state.onboardingGate.loading = false;
        refreshGuildFromServer(data.guildId, data.type, true);
        return;
      }
      if (data.type === 'guild:welcome' && state.welcomeScreen.guildId === data.guildId) {
        loadWelcomeScreen(data.guildId, state.welcomeScreen.userId);
      }
      if (
        data.type === 'guild:emojis' ||
        data.type === 'guild:stickers' ||
        data.type === 'guild:sounds' ||
        data.type === 'guild:welcome' ||
        data.type === 'guild:events' ||
        data.type === 'guild:review' ||
        data.type === 'guild:members' ||
        data.type === 'guild:update'
      ) {
        refreshGuildFromServer(data.guildId, data.type, true);
        return;
      }
      if (data.type === 'guild:removed' || data.type === 'guild:delete') {
        var removedGuildId = data.guildId;
        if (!removedGuildId) return;
        var removedGuild = removeGuildLocally(removedGuildId);
        if (data.type === 'guild:removed' && removedGuild) {
          pushToast('You were removed from ' + (removedGuild.name || 'the server') + '.', 'error');
        } else if (data.type === 'guild:delete' && removedGuild) {
          pushToast('That server was deleted.', 'error');
        }
        return;
      }
      if (data.type === 'ready') {
        setConnection('online');
        if (Array.isArray(data.presences)) {
          data.presences.forEach(function (entry) {
            updateMemberStatus(entry.userId, entry.status || 'online');
          });
        }
        if (Array.isArray(data.voice)) {
          data.voice.forEach(function (entry) {
            if (!entry || !entry.channelId || !entry.userId) return;
            var room = voicePresenceFor(entry.channelId);
            room[entry.userId] = Object.assign({}, room[entry.userId] || {}, entry);
          });
          renderChannels();
          renderVoicePanel();
        }
        return;
      }
      if (data.type === 'presence') {
        updateMemberStatus(data.userId, data.status);
        return;
      }
      if (data.type === 'message:create') {
        if (data.author) rememberAuthor(data.author);
        if (data.message) {
          var createdAuthorId =
            (data.author && data.author.id) || data.message.authorId || '';
          var createdBySelf = Boolean(
            state.user && state.user.id && createdAuthorId === state.user.id,
          );
          if (!createdBySelf) {
            var contentText = String(data.message.content || '');
            var selfName = state.user && state.user.username ? String(state.user.username) : '';
            var mentioned = selfName && new RegExp('(^|[^a-z0-9_])@' + selfName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z0-9_]|$)', 'i').test(contentText);
            playSettingsTone(mentioned ? 'mention' : state.view === 'dms' || data.message.dmId ? 'dm' : 'message');
            if (
              !data.message.forwardedFrom &&
              !(state.view === 'guild' && data.message.channelId === state.activeChannelId)
            ) {
              var notifyAuthor = data.author || authorFor(data.message);
              notifyIncoming(memberLabel(notifyAuthor), contentText.slice(0, 100) || 'New message');
            }
          }
          upsertMessage(data.message, true);
          if (
            state.sidePanel === 'thread' &&
            data.message.channelId === state.activeChannelId &&
            data.message.replyTo &&
            data.message.replyTo.id === state.threadParentId
          ) {
            refreshMessagePanels();
          }
        }
        return;
      }
      if (data.type === 'message:update') {
        if (data.message) {
          upsertMessage(data.message, false);
          if (
            state.sidePanel === 'thread' &&
            data.message.channelId === state.activeChannelId &&
            (data.message.id === state.threadParentId ||
              (data.message.replyTo && data.message.replyTo.id === state.threadParentId))
          ) {
            refreshMessagePanels();
          }
        }
        return;
      }
      if (data.type === 'message:delete') {
        removeMessage(data.messageId, data.channelId);
        if (data.channelId && data.latestAt !== undefined) {
          state.channelMeta[data.channelId] = data.latestAt;
        }
        if (
          data.channelId === state.activeChannelId &&
          state.sidePanel === 'thread' &&
          data.messageId === state.threadParentId
        ) {
          refreshMessagePanels();
        }
        return;
      }
      if (data.type === 'hangout:message') {
        if (data.message) {
          if (data.message.author) rememberAuthor(data.message.author);
          if (state.view === 'hangouts' && state.activeHangoutId === data.hangoutId) {
            upsertHangoutMessage(data.message, true);
          } else {
            var hangoutAuthor = data.message.author || {};
            notifyIncoming(
              memberLabel(hangoutAuthor),
              String(data.message.content || '').slice(0, 100) || 'New message',
            );
          }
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
        if (state.sidePanel === 'pins' && (!data.channelId || data.channelId === state.activeChannelId)) {
          loadPins();
        }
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
        } else {
          if (data.message) {
            notifyIncoming(data.author ? memberLabel(data.author) : 'New message', String(data.message.content || '').slice(0, 100) || 'New message');
          }
          // A peer without its own DM copy gets the base event; refresh the list
          // so unread counts, titles and the open inbox stay current.
          if (data.dmId) loadDms();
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
          cacheActiveDm();
          renderMessages();
        } else if (data.dmId && state.dmCache[data.dmId]) {
          state.dmCache[data.dmId] = state.dmCache[data.dmId].filter(function (message) {
            return message.id !== data.messageId;
          });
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
      if (data.type === 'voice:joined') {
        handleVoiceJoined(data).catch(function () {});
        return;
      }
      if (data.type === 'voice:join') {
        if (!data.channelId || !data.userId) return;
        var joinedRoom = voicePresenceFor(data.channelId);
        joinedRoom[data.userId] = Object.assign({}, joinedRoom[data.userId] || {}, {
          userId: data.userId,
          muted: !!data.muted,
          deafened: !!data.deafened,
          stageRole: data.stageRole || null,
          handRaised: !!data.handRaised,
          handRaisedAt: data.handRaisedAt || null,
        });
        if (
          state.voice &&
          state.voice.roomId === data.channelId &&
          state.user &&
          data.userId !== state.user.id
        ) {
          if (state.voice.peers.indexOf(data.userId) === -1) state.voice.peers.push(data.userId);
          if (
            (!state.voice.sfu || state.voice.sfu.status !== 'connected') &&
            !state.voice.pcs[data.userId]
          ) {
            voicePeerConnection(data.userId);
            if (state.user.id < data.userId) startVoiceOffer(data.userId);
          }
        }
        renderChannels();
        renderVoicePanel();
        return;
      }
      if (data.type === 'voice:leave') {
        if (data.channelId && data.userId && state.voicePresence[data.channelId]) {
          delete state.voicePresence[data.channelId][data.userId];
          if (!Object.keys(state.voicePresence[data.channelId]).length) delete state.voicePresence[data.channelId];
        }
        if (state.voice && state.voice.roomId === data.channelId) {
          if (state.user && data.userId === state.user.id) cleanupLocalVoice();
          else closeVoicePeer(data.userId);
        }
        renderAll();
        return;
      }
      if (data.type === 'voice:state') {
        var stateRoom = voicePresenceFor(data.channelId);
        var stateEntry = stateRoom[data.userId] || { userId: data.userId };
        if (typeof data.muted === 'boolean') stateEntry.muted = data.muted;
        if (typeof data.deafened === 'boolean') stateEntry.deafened = data.deafened;
        stateRoom[data.userId] = stateEntry;
        if (state.voice && state.voice.roomId === data.channelId && state.user && data.userId === state.user.id) {
          if (typeof data.muted === 'boolean') state.voice.muted = data.muted;
          if (typeof data.deafened === 'boolean') state.voice.deafened = data.deafened;
        }
        renderVoicePanel();
        renderChannels();
        return;
      }
      if (data.type === 'voice:stage') {
        var stageRoom = voicePresenceFor(data.channelId);
        var stageEntry = stageRoom[data.userId] || { userId: data.userId };
        if (data.stageRole !== undefined) stageEntry.stageRole = data.stageRole;
        if (typeof data.handRaised === 'boolean') stageEntry.handRaised = data.handRaised;
        stageEntry.handRaisedAt = data.handRaisedAt || null;
        stageRoom[data.userId] = stageEntry;
        if (state.voice && state.voice.roomId === data.channelId && state.user && data.userId === state.user.id) {
          if (data.stageRole !== undefined) state.voice.stageRole = data.stageRole;
          if (typeof data.handRaised === 'boolean') state.voice.handRaised = data.handRaised;
          if (data.stageRole === 'listener') {
            state.voice.muted = true;
            if (state.voice.localStream) {
              state.voice.localStream.getAudioTracks().forEach(function (track) {
                track.enabled = false;
              });
            }
          }
          if (data.stageRole !== undefined && state.voice.kind === 'stage') {
            syncSfuAudio(state.voice);
          }
        }
        renderVoicePanel();
        renderChatHeader();
        return;
      }
      if (data.type === 'voice:error' || data.type === 'voice:stage-error' || data.type === 'voice:soundboard-error') {
        var voiceError = data.message || 'Voice action failed.';
        pushToast(voiceError, 'error');
        if (data.type === 'voice:error' && state.pendingVoiceJoin) {
          state.pendingVoiceJoin = null;
          if (!state.voice) state.call = { incoming: null, active: false, dmId: null, roomId: null };
        }
        setComposerHint(voiceError, true);
        renderAll();
        return;
      }
      if (data.type === 'voice:soundboard') {
        if (
          data.sound &&
          data.sound.url &&
          state.voice &&
          state.voice.roomId === data.channelId &&
          !state.voice.deafened
        ) {
          try {
            var soundClip = new Audio(safeUrl(data.sound.url));
            var soundPlay = soundClip.play();
            if (soundPlay && soundPlay.catch) soundPlay.catch(function () {});
          } catch (soundError) {
            /* audio playback is optional */
          }
        }
        pushToast((data.userName || 'Someone') + ' played ' + ((data.sound && data.sound.name) || 'a sound') + '.');
        return;
      }
      if (data.type === 'rtc') {
        handleRtcMessage(data).catch(function () {});
        return;
      }
      if (data.type === 'dm:call') {
        var callRoom = 'dm:' + data.dmId;
        if (state.voice && state.voice.roomId === callRoom) return;
        if (state.user && state.user.status === 'dnd' && data.group) return;
        if (state.call && state.call.incoming && state.call.incoming.dmId === data.dmId) return;
        if (state.call && state.call.ringTimer) clearTimeout(state.call.ringTimer);
        state.call.incoming = {
          dmId: data.dmId,
          roomId: data.channelId || callRoom,
          from: data.from || {},
          at: data.at || Date.now(),
        };
        state.call.ringTimer = setTimeout(function () {
          if (state.call && state.call.incoming && state.call.incoming.dmId === data.dmId) {
            declineIncomingCall(data.dmId);
          }
        }, 35000);
        renderCallBanner();
        var callerName = (data.from && (data.from.displayName || data.from.username)) || 'Someone';
        var acceptCall = function () {
          acceptIncomingCall(data.dmId);
        };
        var declineCall = function () {
          declineIncomingCall(data.dmId);
        };
        notifyIncoming(
          'Incoming call',
          callerName + ' is calling you',
          acceptCall,
          {
            force: true,
            kind: 'call',
            tag: 'call:' + data.dmId,
            onAccept: acceptCall,
            onDecline: declineCall,
          },
        );
        return;
      }
      if (data.type === 'dm:call-end') {
        dismissCallNotice(data.dmId);
        if (state.call && state.call.ringTimer) {
          clearTimeout(state.call.ringTimer);
          state.call.ringTimer = null;
        }
        if (state.call && state.call.incoming && state.call.incoming.dmId === data.dmId) {
          state.call.incoming = null;
          pushToast(data.timeout ? 'Missed call.' : 'Call ended.');
        }
        if (state.voice && state.voice.kind === 'dm' && state.voice.dmId === data.dmId) {
          cleanupLocalVoice();
        }
        renderAll();
        return;
      }
      if (data.type === 'dm:call-active') {
        for (var di = 0; di < state.dms.length; di += 1) {
          var activeDmEntry = state.dms[di];
          if (activeDmEntry.dm && activeDmEntry.dm.id === data.dmId) {
            activeDmEntry.dm.activeCall = data.active ? { count: data.count || 0 } : null;
            break;
          }
        }
        renderChannels();
        renderChatHeader();
        return;
      }
      if (data.type === 'dm:missed') {
        var missed = data.missed || {};
        var missedCaller = missed.caller && (missed.caller.displayName || missed.caller.username);
        if (data.dmId && missed.id) {
          var existingMissed = state.missedCalls[data.dmId] || [];
          if (!existingMissed.some(function (item) { return item && item.id === missed.id; })) {
            state.missedCalls[data.dmId] = [missed].concat(existingMissed).slice(0, 5);
          }
        }
        pushToast(data.group ? 'Missed group call.' : 'Missed call' + (missedCaller ? ' from ' + missedCaller : '') + '.');
        if (state.view === 'dms' && state.activeDmId === data.dmId) renderMessages();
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
        if (state.voice) {
          cleanupLocalVoice();
          renderAll();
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
      if (state.view === 'guild' && guildPostingLocked(activeGuild())) {
        setComposerHint('Read and accept the server rules, or wait for your timeout to end, before posting.', true);
        return;
      }
      if (state.uploading) {
        setComposerHint('Wait for the upload to finish.', true);
        return;
      }
      var content = input.value;
      var mediaIds = state.uploads.map(function (item) {
        return item.id;
      });
      if (state.view === 'hangouts') {
        if (!state.activeHangoutId) {
          setComposerHint('Pick or start a hangout to type.', true);
          return;
        }
        if (!content.trim()) {
          setComposerHint('Write a message first.', true);
          return;
        }
        setComposerHint('Sending…', false);
        try {
          var hangoutResult = await api(
            '/api/hangouts/' + encodeURIComponent(state.activeHangoutId) + '/messages',
            { method: 'POST', body: { content: content } },
          );
          input.value = '';
          state.uploads = [];
          renderUploads();
          setComposerHint('', false);
          if (hangoutResult && hangoutResult.message) upsertHangoutMessage(hangoutResult.message, true);
        } catch (error) {
          if (error.status === 401) {
            window.location.href = '/login';
            return;
          }
          setComposerHint(error.message || 'Could not send the message.', true);
        }
        return;
      }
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
        if (state.replyTarget) body.replyTo = state.replyTarget.id;
        var result = await api('/api/channels/' + encodeURIComponent(channel.id) + '/messages', {
          method: 'POST',
          body: body,
        });
        input.value = '';
        state.uploads = [];
        state.replyTarget = null;
        renderUploads();
        renderComposer();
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
        var editMsgButton = target.closest('[data-edit-message]');
        if (editMsgButton) {
          event.preventDefault();
          beginEditMessage(editMsgButton.getAttribute('data-edit-message'));
          return;
        }
        var cancelEditButton = target.closest('[data-edit-cancel]');
        if (cancelEditButton) {
          event.preventDefault();
          cancelEditMessage();
          return;
        }
        var deleteMsgButton = target.closest('[data-delete-message]');
        if (deleteMsgButton) {
          event.preventDefault();
          deleteMessageById(deleteMsgButton.getAttribute('data-delete-message'));
          return;
        }
        var pollToggleButton = target.closest('[data-poll-toggle]');
        if (pollToggleButton) {
          event.preventDefault();
          if (state.flags.canCreatePolls !== true) return;
          state.pollBuilderOpen = !state.pollBuilderOpen;
          state.pollError = '';
          if (!state.pollBuilderOpen) resetPollDraft();
          renderPollBuilder();
          if (state.pollBuilderOpen) {
            var pollQuestionInput = $('[data-poll-question]');
            if (pollQuestionInput) pollQuestionInput.focus();
          }
          return;
        }
        var pollAddOption = target.closest('[data-poll-add-option]');
        if (pollAddOption) {
          event.preventDefault();
          if (state.pollOptions.length >= 10) return;
          state.pollOptions.push('');
          state.pollError = '';
          renderPollBuilder();
          var optionInputs = $all('[data-poll-option]');
          if (optionInputs.length) optionInputs[optionInputs.length - 1].focus();
          return;
        }
        var pollRemoveOption = target.closest('[data-poll-remove-option]');
        if (pollRemoveOption) {
          event.preventDefault();
          if (state.pollOptions.length <= 2) return;
          var removeIndex = Number(pollRemoveOption.getAttribute('data-poll-remove-option'));
          if (isFinite(removeIndex) && removeIndex >= 0 && removeIndex < state.pollOptions.length) {
            state.pollOptions.splice(removeIndex, 1);
            state.pollError = '';
            renderPollBuilder();
          }
          return;
        }
        var pollCancel = target.closest('[data-poll-cancel]');
        if (pollCancel) {
          event.preventDefault();
          state.pollBuilderOpen = false;
          resetPollDraft();
          renderPollBuilder();
          return;
        }
        var reactionPickerButton = target.closest('[data-reaction-picker]');
        if (reactionPickerButton) {
          event.preventDefault();
          var pickerId = reactionPickerButton.getAttribute('data-reaction-picker');
          state.reactionPickerFor = state.reactionPickerFor === pickerId ? null : pickerId;
          renderMessages();
          return;
        }
        var reactionButton = target.closest('[data-toggle-reaction]');
        if (reactionButton) {
          event.preventDefault();
          toggleReaction(
            reactionButton.getAttribute('data-toggle-reaction'),
            reactionButton.getAttribute('data-reaction-emoji'),
          );
          return;
        }
        var saveMessageButton = target.closest('[data-toggle-save]');
        if (saveMessageButton) {
          event.preventDefault();
          toggleSaveById(saveMessageButton.getAttribute('data-toggle-save'));
          return;
        }
        var pinMessageButton = target.closest('[data-toggle-pin]');
        if (pinMessageButton) {
          event.preventDefault();
          togglePin(pinMessageButton.getAttribute('data-toggle-pin'));
          return;
        }
        var replyMessageButton = target.closest('[data-reply-message]');
        if (replyMessageButton) {
          event.preventDefault();
          setReplyTarget(replyMessageButton.getAttribute('data-reply-message'));
          return;
        }
        var forwardMessageButton = target.closest('[data-forward-message]');
        if (forwardMessageButton) {
          event.preventDefault();
          openForwardModal(forwardMessageButton.getAttribute('data-forward-message'));
          return;
        }
        var openImageButton = target.closest('[data-open-image]');
        if (openImageButton) {
          event.preventDefault();
          openImageViewer(
            openImageButton.getAttribute('data-open-image'),
            openImageButton.getAttribute('data-image-name'),
          );
          return;
        }
        var closeImageViewerButton = target.closest('[data-close-image-viewer]');
        if (closeImageViewerButton) {
          event.preventDefault();
          closeImageViewer();
          return;
        }
        var reportMessageButton = target.closest('[data-report-message]');
        if (reportMessageButton) {
          event.preventDefault();
          var reportMessageId = reportMessageButton.getAttribute('data-report-message');
          if (state.view === 'dms') {
            openReportModal({ dmMessageId: reportMessageId, label: 'this message' });
          } else {
            openReportModal({ messageId: reportMessageId, label: 'this message' });
          }
          return;
        }
        var dmReportButton = target.closest('[data-dm-report]');
        if (dmReportButton) {
          event.preventDefault();
          var reportDmEntry = findDmEntry(dmReportButton.getAttribute('data-dm-report'));
          var reportPeer = reportDmEntry && reportDmEntry.dm ? reportDmEntry.dm.peer : null;
          if (reportPeer && reportPeer.id) {
            openReportModal({
              userId: reportPeer.id,
              label: '@' + (reportPeer.username || memberLabel(reportPeer)),
            });
          }
          return;
        }
        var dmReportGroupButton = target.closest('[data-dm-report-group]');
        if (dmReportGroupButton) {
          event.preventDefault();
          openReportModal({ dmId: dmReportGroupButton.getAttribute('data-dm-report-group'), label: 'this group' });
          return;
        }
        var closeReportModalButton = target.closest('[data-close-report-modal]');
        if (closeReportModalButton) {
          event.preventDefault();
          closeReportModal();
          return;
        }
        if (target.hasAttribute && target.hasAttribute('data-report-modal')) {
          closeReportModal();
          return;
        }
        var closeForwardModalButton = target.closest('[data-close-forward-modal]');
        if (closeForwardModalButton) {
          event.preventDefault();
          closeForwardModal();
          return;
        }
        var forwardChannelButton = target.closest('[data-forward-channel]');
        if (forwardChannelButton) {
          event.preventDefault();
          forwardMessageTo(forwardChannelButton.getAttribute('data-forward-channel'));
          return;
        }
        if (target.hasAttribute && target.hasAttribute('data-forward-modal')) {
          closeForwardModal();
          return;
        }
        var openInboxButton = target.closest('[data-open-inbox]');
        if (openInboxButton) {
          event.preventDefault();
          openInbox();
          return;
        }
        var closeInboxButton = target.closest('[data-close-inbox]');
        if (closeInboxButton) {
          event.preventDefault();
          closeInbox();
          return;
        }
        if (target.hasAttribute && target.hasAttribute('data-inbox-modal')) {
          closeInbox();
          return;
        }
        var inboxTabButton = target.closest('[data-inbox-tab]');
        if (inboxTabButton) {
          event.preventDefault();
          selectInboxTab(inboxTabButton.getAttribute('data-inbox-tab'));
          return;
        }
        var inboxMarkAll = target.closest('[data-inbox-mark-all]');
        if (inboxMarkAll) {
          event.preventDefault();
          markAllInboxRead();
          return;
        }
        var inboxAccept = target.closest('[data-inbox-request-accept]');
        if (inboxAccept) {
          event.preventDefault();
          answerInboxRequest(inboxAccept.getAttribute('data-inbox-request-accept'), true);
          return;
        }
        var inboxDecline = target.closest('[data-inbox-request-decline]');
        if (inboxDecline) {
          event.preventDefault();
          answerInboxRequest(inboxDecline.getAttribute('data-inbox-request-decline'), false);
          return;
        }
        var inboxChannel = target.closest('[data-inbox-open-channel]');
        if (inboxChannel) {
          event.preventDefault();
          openInboxChannel(
            inboxChannel.getAttribute('data-inbox-guild'),
            inboxChannel.getAttribute('data-inbox-open-channel'),
          );
          return;
        }
        var inboxDm = target.closest('[data-inbox-open-dm]');
        if (inboxDm) {
          event.preventDefault();
          closeInbox();
          openDm(inboxDm.getAttribute('data-inbox-open-dm'), true);
          return;
        }
        var cancelReplyButton = target.closest('[data-cancel-reply]');
        if (cancelReplyButton) {
          event.preventDefault();
          cancelReply();
          return;
        }
        var openThreadButton = target.closest('[data-open-thread]');
        if (openThreadButton) {
          event.preventDefault();
          openThread(openThreadButton.getAttribute('data-open-thread'));
          return;
        }
        var pollVoteButton = target.closest('[data-poll-vote]');
        if (pollVoteButton) {
          event.preventDefault();
          togglePollVote(
            pollVoteButton.getAttribute('data-poll-vote'),
            Number(pollVoteButton.getAttribute('data-poll-index')),
          );
          return;
        }
        var openPanelButton = target.closest('[data-open-panel]');
        if (openPanelButton) {
          event.preventDefault();
          openSidePanel(openPanelButton.getAttribute('data-open-panel'));
          return;
        }
        var closePanelButton = target.closest('[data-close-panel]');
        if (closePanelButton) {
          event.preventDefault();
          closeSidePanel();
          return;
        }
        var jumpMessageButton = target.closest('[data-jump-message-id]');
        if (jumpMessageButton) {
          event.preventDefault();
          jumpToMessage(
            jumpMessageButton.getAttribute('data-jump-message-id'),
            jumpMessageButton.getAttribute('data-jump-channel'),
            jumpMessageButton.getAttribute('data-jump-dm'),
          );
          return;
        }
        var unsaveButton = target.closest('[data-unsave-message]');
        if (unsaveButton) {
          event.preventDefault();
          removeSavedItem(
            unsaveButton.getAttribute('data-unsave-message'),
            unsaveButton.getAttribute('data-unsave-dm') === '1',
          );
          return;
        }
        var unpinButton = target.closest('[data-unpin-pin]');
        if (unpinButton) {
          event.preventDefault();
          unpinFromPanel(unpinButton.getAttribute('data-unpin-pin'));
          return;
        }
        var dmRenameButton = target.closest('[data-dm-rename]');
        if (dmRenameButton) {
          event.preventDefault();
          renameGroupDm(dmRenameButton.getAttribute('data-dm-rename'));
          return;
        }
        var dmAddButton = target.closest('[data-dm-add-member]');
        if (dmAddButton) {
          event.preventDefault();
          addGroupMember(dmAddButton.getAttribute('data-dm-add-member'));
          return;
        }
        var dmInviteButton = target.closest('[data-dm-invite]');
        if (dmInviteButton) {
          event.preventDefault();
          inviteToGroup(dmInviteButton.getAttribute('data-dm-invite'));
          return;
        }
        var dmInviteLinkButton = target.closest('[data-dm-invite-link]');
        if (dmInviteLinkButton) {
          event.preventDefault();
          showGroupInviteLink(dmInviteLinkButton.getAttribute('data-dm-invite-link'));
          return;
        }
        var dmRemoveButton = target.closest('[data-dm-remove-member]');
        if (dmRemoveButton) {
          event.preventDefault();
          removeGroupMember(dmRemoveButton.getAttribute('data-dm-remove-member'));
          return;
        }
        var dmInviteAcceptButton = target.closest('[data-dm-invite-accept]');
        if (dmInviteAcceptButton) {
          event.preventDefault();
          acceptDmInvite(dmInviteAcceptButton.getAttribute('data-dm-invite-accept'));
          return;
        }
        var dmInviteDeclineButton = target.closest('[data-dm-invite-decline]');
        if (dmInviteDeclineButton) {
          event.preventDefault();
          declineDmInvite(dmInviteDeclineButton.getAttribute('data-dm-invite-decline'));
          return;
        }
        var dmCallButton = target.closest('[data-dm-call]');
        if (dmCallButton) {
          event.preventDefault();
          startDmCall(dmCallButton.getAttribute('data-dm-call'));
          return;
        }
        var callAcceptButton = target.closest('[data-call-accept]');
        if (callAcceptButton) {
          event.preventDefault();
          acceptIncomingCall(callAcceptButton.getAttribute('data-call-accept'));
          return;
        }
        var callDeclineButton = target.closest('[data-call-decline]');
        if (callDeclineButton) {
          event.preventDefault();
          declineIncomingCall(callDeclineButton.getAttribute('data-call-decline'));
          return;
        }
        var callEndButton = target.closest('[data-call-end]');
        if (callEndButton) {
          event.preventDefault();
          endActiveCall();
          return;
        }
        var missedCallButton = target.closest('[data-missed-call]');
        if (missedCallButton) {
          event.preventDefault();
          startDmCall(missedCallButton.getAttribute('data-missed-call'));
          return;
        }
        var missedDismissButton = target.closest('[data-missed-dismiss]');
        if (missedDismissButton) {
          event.preventDefault();
          dismissMissedCall(
            missedDismissButton.getAttribute('data-missed-dismiss'),
            missedDismissButton.getAttribute('data-missed-id'),
          );
          return;
        }
        var voiceJoinButton = target.closest('[data-voice-join]');
        if (voiceJoinButton) {
          event.preventDefault();
          joinVoiceRoom(voiceJoinButton.getAttribute('data-voice-join'));
          return;
        }
        var voiceLeaveButton = target.closest('[data-voice-leave]');
        if (voiceLeaveButton) {
          event.preventDefault();
          leaveVoiceRoom();
          return;
        }
        var voiceMuteButton = target.closest('[data-voice-mute]');
        if (voiceMuteButton) {
          event.preventDefault();
          if (state.voice) setVoiceMuted(!state.voice.muted);
          return;
        }
        var voiceDeafenButton = target.closest('[data-voice-deafen]');
        if (voiceDeafenButton) {
          event.preventDefault();
          if (state.voice) setVoiceDeafened(!state.voice.deafened);
          return;
        }
        var voiceVideoButton = target.closest('[data-voice-video]');
        if (voiceVideoButton) {
          event.preventDefault();
          toggleVoiceVideo();
          return;
        }
        var voiceScreenButton = target.closest('[data-voice-screen]');
        if (voiceScreenButton) {
          event.preventDefault();
          toggleVoiceScreen();
          return;
        }
        var stageHandButton = target.closest('[data-voice-stage-hand]');
        if (stageHandButton) {
          event.preventDefault();
          if (state.voice) voiceStageAction('hand', { raise: !state.voice.handRaised });
          return;
        }
        var stageInviteButton = target.closest('[data-voice-stage-invite]');
        if (stageInviteButton) {
          event.preventDefault();
          voiceStageAction('invite', { targetId: stageInviteButton.getAttribute('data-voice-stage-invite') });
          return;
        }
        var stageAudienceButton = target.closest('[data-voice-stage-audience]');
        if (stageAudienceButton) {
          event.preventDefault();
          voiceStageAction('audience', { targetId: stageAudienceButton.getAttribute('data-voice-stage-audience') });
          return;
        }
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
        var hangoutsView = target.closest('[data-view-hangouts]');
        if (hangoutsView && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
          event.preventDefault();
          showHangoutsView();
          return;
        }
        var hangoutNew = target.closest('[data-hangout-new]');
        if (hangoutNew) {
          event.preventDefault();
          state.hangoutCreateOpen = !state.hangoutCreateOpen;
          if (state.hangoutCreateOpen && !state.friendsLoaded) loadFriends();
          renderChannels();
          var hangoutNameInput = $('[data-hangout-name]');
          if (hangoutNameInput) hangoutNameInput.focus();
          return;
        }
        var hangoutCancel = target.closest('[data-hangout-cancel]');
        if (hangoutCancel) {
          event.preventDefault();
          state.hangoutCreateOpen = false;
          state.hangoutCreateName = '';
          state.hangoutCreateMembers = {};
          renderChannels();
          return;
        }
        var hangoutLink = target.closest('[data-hangout-id]');
        if (hangoutLink && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
          event.preventDefault();
          openHangout(hangoutLink.getAttribute('data-hangout-id'));
          return;
        }
        var soundboardToggle = target.closest('[data-soundboard-toggle]');
        if (soundboardToggle) {
          event.preventDefault();
          toggleSoundboard();
          return;
        }
        var soundboardPlay = target.closest('[data-soundboard-play]');
        if (soundboardPlay) {
          event.preventDefault();
          playSoundboardSound(soundboardPlay.getAttribute('data-soundboard-play'));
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
        var dmRetry = target.closest('[data-dm-retry]');
        if (dmRetry) {
          event.preventDefault();
          loadDmMessages(dmRetry.getAttribute('data-dm-retry'));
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
        var openServerSettingsButton = target.closest('[data-open-server-settings]');
        if (openServerSettingsButton) {
          event.preventDefault();
          openServerSettings();
          return;
        }
        var closeServerSettingsButton = target.closest('[data-close-server-settings]');
        if (closeServerSettingsButton) {
          event.preventDefault();
          closeServerSettings();
          return;
        }
        var serverSettingsTab = target.closest('[data-server-settings-tab]');
        if (serverSettingsTab) {
          event.preventDefault();
          selectServerSettingsTab(serverSettingsTab.getAttribute('data-server-settings-tab'));
          return;
        }
        if (target.hasAttribute && target.hasAttribute('data-server-settings-modal')) {
          closeServerSettings();
          return;
        }
        var openChannelSettingsButton = target.closest('[data-open-channel-settings]');
        if (openChannelSettingsButton) {
          event.preventDefault();
          openChannelSettings();
          return;
        }
        var closeChannelSettingsButton = target.closest('[data-close-channel-settings]');
        if (closeChannelSettingsButton) {
          event.preventDefault();
          closeChannelSettings();
          return;
        }
        if (target.hasAttribute && target.hasAttribute('data-channel-settings-modal')) {
          closeChannelSettings();
          return;
        }
        var openGuildModalButton = target.closest('[data-open-guild-modal]');
        if (openGuildModalButton) {
          event.preventDefault();
          openGuildModal();
          return;
        }
        var closeGuildModalButton = target.closest('[data-close-guild-modal]');
        if (closeGuildModalButton) {
          event.preventDefault();
          closeGuildModal();
          return;
        }
        if (target.hasAttribute && target.hasAttribute('data-guild-modal')) {
          closeGuildModal();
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

      document.addEventListener('submit', function (event) {
        var form = event.target;
        if (form && form.closest && form.closest('[data-message-edit-form]')) {
          event.preventDefault();
          saveEditingMessage();
          return;
        }
        if (form && form.closest && form.closest('[data-hangout-create-form]')) {
          event.preventDefault();
          createHangout();
          return;
        }
        if (form && form.closest && form.closest('[data-panel-search-form]')) {
          event.preventDefault();
          var searchInput = form.querySelector('[data-panel-search-input]');
          runSearch(searchInput ? searchInput.value : '');
          return;
        }
        if (form && form.closest && form.closest('[data-thread-form]')) {
          event.preventDefault();
          sendThreadReply(form);
          return;
        }
        if (form && form.closest && form.closest('[data-channel-settings-form]')) {
          event.preventDefault();
          saveChannelSettings();
          return;
        }
        if (form && form.closest && form.closest('[data-report-form]')) {
          event.preventDefault();
          submitReport(event);
          return;
        }
        if (form && form.closest && form.closest('[data-poll-form]')) {
          event.preventDefault();
          submitPoll(form);
        }
      });

      document.addEventListener('keydown', function (event) {
        var target = event.target;
        if (
          target &&
          target.matches &&
          target.matches('[data-thread-input]') &&
          event.key === 'Enter' &&
          !event.shiftKey
        ) {
          event.preventDefault();
          var form = target.closest('[data-thread-form]');
          if (form) sendThreadReply(form);
        }
        if (event.key === 'Tab') {
          var openImageViewer = $('[data-image-viewer]');
          if (openImageViewer) {
            trapModalFocus(event, openImageViewer);
            return;
          }
          var openGate = $('[data-onboarding-gate]');
          if (openGate && !openGate.hidden) {
            trapModalFocus(event, openGate);
            return;
          }
          var openWelcome = $('[data-welcome-modal]');
          if (openWelcome && !openWelcome.hidden) {
            trapModalFocus(event, openWelcome);
            return;
          }
          var openForward = $('[data-forward-modal]');
          if (openForward && !openForward.hidden) trapModalFocus(event, openForward);
          var openReport = $('[data-report-modal]');
          if (openReport && !openReport.hidden) trapModalFocus(event, openReport);
          var openInbox = $('[data-inbox-modal]');
          if (openInbox && !openInbox.hidden) trapModalFocus(event, openInbox);
          var openServerSettingsModal = $('[data-server-settings-modal]');
          if (openServerSettingsModal && !openServerSettingsModal.hidden) {
            trapModalFocus(event, openServerSettingsModal);
          }
          var openChannelSettingsModal = $('[data-channel-settings-modal]');
          if (openChannelSettingsModal && !openChannelSettingsModal.hidden) {
            trapModalFocus(event, openChannelSettingsModal);
          }
        }
        if (event.key === 'Escape') {
          var openImageViewer = $('[data-image-viewer]');
          if (openImageViewer) {
            closeImageViewer();
            return;
          }
          var gateModal = $('[data-onboarding-gate]');
          if (gateModal && !gateModal.hidden) return;
          var welcomeModal = $('[data-welcome-modal]');
          if (welcomeModal && !welcomeModal.hidden) return;
          var inboxModal = $('[data-inbox-modal]');
          if (inboxModal && !inboxModal.hidden) {
            closeInbox();
            return;
          }
          var forwardModal = $('[data-forward-modal]');
          if (forwardModal && !forwardModal.hidden) {
            closeForwardModal();
            return;
          }
          var reportModal = $('[data-report-modal]');
          if (reportModal && !reportModal.hidden) {
            closeReportModal();
            return;
          }
          var channelSettingsModal = $('[data-channel-settings-modal]');
          if (channelSettingsModal && !channelSettingsModal.hidden) {
            closeChannelSettings();
            return;
          }
          var serverSettingsModal = $('[data-server-settings-modal]');
          if (serverSettingsModal && !serverSettingsModal.hidden) {
            closeServerSettings();
            return;
          }
          var guildModal = $('[data-guild-modal]');
          if (guildModal && !guildModal.hidden) {
            closeGuildModal();
            return;
          }
          var settingsModal = $('[data-settings-modal]');
          if (settingsModal && !settingsModal.hidden) return;
          if (state.sidePanel) closeSidePanel();
        }
      });

      document.addEventListener('input', function (event) {
        var target = event.target;
        if (target && target.matches && target.matches('[data-hangout-name]')) {
          state.hangoutCreateName = target.value;
        }
        if (target && target.matches && target.matches('[data-poll-question]')) {
          state.pollQuestion = target.value;
        }
        if (target && target.matches && target.matches('[data-poll-option]')) {
          var pollOptionIndex = Number(target.getAttribute('data-poll-option'));
          if (isFinite(pollOptionIndex) && pollOptionIndex >= 0 && pollOptionIndex < state.pollOptions.length) {
            state.pollOptions[pollOptionIndex] = target.value;
          }
        }
        if (target && target.matches && target.matches('[data-forward-search]')) {
          state.forwardSearch = target.value;
          renderForwardList();
        }
      });

      document.addEventListener('change', function (event) {
        var target = event.target;
        if (target && target.matches && target.matches('[data-hangout-friend]')) {
          state.hangoutCreateMembers[target.value] = !!target.checked;
        }
        if (target && target.matches && target.matches('[data-poll-duration]')) {
          state.pollDuration = target.value;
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
        if (state.lockTimer) clearInterval(state.lockTimer);
        if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
        cleanupLocalVoice();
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
      wireVoicePushToTalk();
      wireGuildModal();
      $all('[data-server-notice]').forEach(function (node) {
        if (node.parentNode) node.parentNode.removeChild(node);
      });
      var params = new URLSearchParams(window.location.search);
      var bootPathGuild = window.location.pathname.match(/^\/g\/([^/]+)(?:\/([^/]+))?\/?$/);
      var wantedChannel =
        params.get('channel') || (bootPathGuild && bootPathGuild[2] ? decodeURIComponent(bootPathGuild[2]) : '');
      var bootPath = '/api/bootstrap';
      if (wantedChannel && /^[0-9a-fA-F-]{36}$/.test(wantedChannel)) {
        bootPath += '?channel=' + encodeURIComponent(wantedChannel);
      }
      var data;
      try {
        data = await api(bootPath);
      } catch (error) {
        if (error.status === 401) {
          var here = window.location.pathname + window.location.search;
          var mode = params.get('mode');
          var page = mode === 'register' || mode === 'signup' ? '/register' : '/login';
          window.location.href = page + '?next=' + encodeURIComponent(here);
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
      state.savedIds = {};
      if (Array.isArray(data.savedIds)) {
        data.savedIds.forEach(function (id) {
          if (id) state.savedIds[id] = true;
        });
      }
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
      if (data.appearance && typeof data.appearance === 'object') {
        state.appearance = data.appearance;
      }
      applyAppearance(state.appearance || {});
      var bootParams = new URLSearchParams(window.location.search);
      var pathDm = window.location.pathname.match(/^\/dm\/([^/]+)\/?$/);
      var pathSettings = window.location.pathname.match(/^\/settings\/([^/]+)\/?$/);
      var wantedDm = bootParams.get('dm') || (pathDm ? decodeURIComponent(pathDm[1]) : '');
      var wantedView =
        bootParams.get('view') ||
        (window.location.pathname === '/dms' ? 'dms' : window.location.pathname === '/friends' ? 'friends' : '');
      var target = pickInitialTarget();
      var wantedHangout = bootParams.get('hangout');
      var wantedJoin = bootParams.get('join');
      var wantedEmailInvite = bootParams.get('emailInvite');
      var wantedSettings = bootParams.get('settings') || (pathSettings ? decodeURIComponent(pathSettings[1]) : '');
      if (wantedDm) {
        state.view = 'dms';
        state.activeDmId = wantedDm;
      } else if (wantedView === 'dms') {
        state.view = 'dms';
      } else if (wantedView === 'friends') {
        state.view = 'friends';
      } else if (wantedView === 'hangouts') {
        state.view = 'hangouts';
        if (wantedHangout) state.activeHangoutId = wantedHangout;
      }
      renderAll();
      var wantedInvite = bootParams.get('invite');
      if (wantedInvite) {
        openGuildModal();
        var inviteInput = $('[data-guild-join] input[name="invite"]');
        if (inviteInput) inviteInput.value = wantedInvite;
      }
      if (wantedJoin) {
        try {
          var joinResult = await api('/api/directory/' + encodeURIComponent(wantedJoin) + '/join', {
            method: 'POST',
          });
          if (joinResult && joinResult.guild && joinResult.guild.id) {
            adoptGuild(joinResult.guild);
            selectGuild(joinResult.guild.id);
            renderAll();
          }
        } catch (joinError) {
          pushToast(joinError.message || 'Could not join that server.', 'error');
        }
      }
      if (wantedEmailInvite) {
        try {
          var emailJoin = await api(
            '/api/invite-email/' + encodeURIComponent(wantedEmailInvite) + '/accept',
            { method: 'POST' },
          );
          if (emailJoin && emailJoin.guild && emailJoin.guild.id) {
            adoptGuild(emailJoin.guild);
            selectGuild(emailJoin.guild.id);
            renderAll();
          }
        } catch (emailError) {
          pushToast(emailError.message || 'Could not accept that invitation.', 'error');
        }
      }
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
      } else if (state.view === 'hangouts') {
        var hangoutJobs = [];
        if (!state.hangoutsLoaded) hangoutJobs.push(loadHangouts());
        if (!state.friendsLoaded) hangoutJobs.push(loadFriends());
        if (hangoutJobs.length) await Promise.all(hangoutJobs);
        if (state.view === 'hangouts') {
          renderAll();
          if (state.activeHangoutId) {
            if (findHangout(state.activeHangoutId)) openHangout(state.activeHangoutId, false);
            else state.activeHangoutId = null;
          }
        }
      } else if (state.activeChannelId) {
        markRead(state.activeChannelId);
        if (!target.loaded) await loadMessages(state.activeChannelId);
        else scrollToBottom();
      }
      if (!state.dmsLoaded) loadDms();
      if (!state.friendsLoaded) loadFriends();
      wireSettings();
      if (wantedSettings) openSettings(wantedSettings);
      connectSocket();
      state.heartbeatTimer = setInterval(sendHeartbeat, 25000);
      state.lockTimer = setInterval(refreshChatLockClock, 5000);
    }

    boot();
  }

  function start() {
    var body = document.body;
    if (!body) return;
    if ('serviceWorker' in navigator) {
      try {
        navigator.serviceWorker.register('/service-worker').catch(function () {});
      } catch (error) {
        /* offline support is optional */
      }
    }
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
