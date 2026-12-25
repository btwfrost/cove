// One description of the public status snapshot, shared by the server page,
// the small browser helper and the React status page. It turns the JSON from
// /api/status into the words and tones every surface shows, so a wording or
// state change lands in one place.

/**
 * @typedef {'good' | 'bad' | 'plain'} Tone
 * @typedef {Object} StatusEmail
 * @property {string} state
 * @property {{ at: string | number } | null | undefined} [lastSend]
 * @typedef {Object} StatusServer
 * @property {string} code
 * @property {string} name
 * @property {string} [blurb]
 * @property {'up' | 'down' | 'unknown'} state
 * @property {boolean} [here]
 * @property {number | null} [rttMs]
 * @typedef {Object} StatusPeerNetwork
 * @property {boolean} enabled
 * @property {number} configured
 * @property {number} answered
 * @property {number} [failed]
 * @typedef {Object} StatusVoice
 * @property {number} [localSeats]
 * @property {number} [evictions]
 * @property {number} [peerErrors]
 * @property {number} [duplicateEvents]
 * @property {{ state?: string, staleSeats?: number | null, checkedAt?: number | null }} [drift]
 * @typedef {Object} StatusSnapshot
 * @property {boolean} ok
 * @property {string} version
 * @property {string} [regionName]
 * @property {StatusServer[]} servers
 * @property {number} checkedServers
 * @property {number} totalServers
 * @property {number} uptimeSeconds
 * @property {'up' | 'down' | 'not checked'} database
 * @property {{ users: number, guilds: number, messages: number } | null} [data]
 * @property {string | number | null} [countsAt]
 * @property {{ connections: number }} socket
 * @property {number} voiceRooms
 * @property {StatusEmail} email
 * @property {StatusPeerNetwork} [peerNetwork]
 * @property {StatusVoice} [voice]
 * @property {string | number} checkedAt
 * @typedef {Object} StatusRow
 * @property {string} id
 * @property {string} label
 * @property {string} value
 * @property {Tone} tone
 * @typedef {Object} PeerView
 * @property {string} state
 * @property {string} label
 * @property {Tone} tone
 * @property {string} summary
 * @property {StatusRow[]} rows
 * @property {boolean} attention
 * @property {boolean} networkBad
 * @property {boolean} driftBad
 */

/** @param {string | undefined} state */
function describeEmail(state) {
  switch (state) {
    case 'inactive':
      return {
        value: 'Sender inactive',
        good: false,
        title: 'Email codes are not being sent',
        body: 'Brevo has not confirmed the sending address. A new account cannot verify its email until the sender is active.',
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

/** @param {number} seconds */
function formatUptime(seconds) {
  const plural = (value, unit) => `${value} ${unit}${value === 1 ? '' : 's'}`;
  if (seconds < 60) return plural(seconds, 'second');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return plural(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return plural(hours, 'hour');
  return plural(Math.floor(hours / 24), 'day');
}

/** @param {unknown} value */
function cleanCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
}

/** @param {StatusServer} server */
export function regionView(server) {
  const label =
    server.state === 'up'
      ? server.here
        ? 'You are here'
        : 'Operational'
      : server.state === 'down'
        ? 'Outage'
        : 'Not checked';
  const color =
    server.state === 'up' ? '#57f287' : server.state === 'down' ? '#fa777c' : '#949ba4';
  const dot =
    server.state === 'up' ? '#23a55a' : server.state === 'down' ? '#f23f43' : '#80848e';
  return { label, color, dot };
}

/** @param {StatusSnapshot | null | undefined} status */
function driftRow(status) {
  const drift = status?.voice?.drift;
  const state = String(drift?.state ?? 'unknown');
  if (state === 'clear') {
    return { id: 'peer-drift', label: 'Voice seat check', value: 'Clear', tone: 'good', bad: false };
  }
  if (state === 'drift') {
    const staleSeats = cleanCount(drift?.staleSeats);
    return {
      id: 'peer-drift',
      label: 'Voice seat check',
      value: staleSeats ? `${staleSeats} stale seat${staleSeats === 1 ? '' : 's'}` : 'Needs attention',
      tone: 'bad',
      bad: true,
    };
  }
  return {
    id: 'peer-drift',
    label: 'Voice seat check',
    value: state === 'off' ? 'Off' : 'Not checked',
    tone: 'plain',
    bad: false,
  };
}

/**
 * @param {StatusSnapshot} status
 * @param {string} answeredLabel
 * @param {Tone} answeredTone
 * @returns {StatusRow[]}
 */
function buildPeerRows(status, answeredLabel, answeredTone) {
  const drift = driftRow(status);
  return [
    { id: 'peer-answered', label: 'Peers answering', value: answeredLabel, tone: answeredTone },
    { id: drift.id, label: drift.label, value: drift.value, tone: drift.tone },
    {
      id: 'peer-errors',
      label: 'Peer errors since start',
      value: String(cleanCount(status.voice?.peerErrors)),
      tone: 'plain',
    },
    {
      id: 'peer-duplicates',
      label: 'Events delivered twice',
      value: String(cleanCount(status.voice?.duplicateEvents)),
      tone: 'plain',
    },
  ];
}

/**
 * Peer network health for the status page. It shows counts only, never peer
 * addresses or machine ids. A stale entry in COVE_PEERS lowers `answered`
 * below `configured`, so the page and the alert checks can name it.
 *
 * @param {StatusSnapshot | null | undefined} status
 * @param {boolean} [failed]
 * @returns {PeerView}
 */
export function peerView(status, failed = false) {
  const drift = driftRow(status);
  if (failed) {
    const rows = status
      ? buildPeerRows(
          status,
          status.peerNetwork?.enabled
            ? 'Unreachable'
            : status.peerNetwork
              ? 'Off'
              : 'Not reported',
          'plain',
        )
      : [
          { id: 'peer-answered', label: 'Peers answering', value: 'Unreachable', tone: 'bad' },
          { id: drift.id, label: drift.label, value: '—', tone: 'plain' },
          { id: 'peer-errors', label: 'Peer errors since start', value: '—', tone: 'plain' },
          { id: 'peer-duplicates', label: 'Events delivered twice', value: '—', tone: 'plain' },
        ];
    return {
      state: 'unknown',
      label: 'Unreachable',
      tone: 'bad',
      summary: 'Cannot check peer health until the status API answers again.',
      rows,
      attention: false,
      networkBad: false,
      driftBad: false,
    };
  }
  if (!status) {
    return {
      state: 'loading',
      label: 'Checking…',
      tone: 'plain',
      summary: 'Checking the peer network.',
      rows: [
        { id: 'peer-answered', label: 'Peers answering', value: 'Checking…', tone: 'plain' },
        { id: 'peer-drift', label: drift.label, value: 'Checking…', tone: 'plain' },
        { id: 'peer-errors', label: 'Peer errors since start', value: '—', tone: 'plain' },
        { id: 'peer-duplicates', label: 'Events delivered twice', value: '—', tone: 'plain' },
      ],
      attention: false,
      networkBad: false,
      driftBad: false,
    };
  }

  const driftBad = Boolean(drift.bad);
  const network =
    status.peerNetwork && typeof status.peerNetwork === 'object' ? status.peerNetwork : null;
  if (!network) {
    return {
      state: 'unknown',
      label: 'Not reported',
      tone: 'plain',
      summary: 'This server does not report peer network health.',
      rows: buildPeerRows(status, 'Not reported', 'plain'),
      attention: driftBad,
      networkBad: false,
      driftBad,
    };
  }
  if (!network.enabled) {
    const summary = driftBad
      ? `The peer network is off. This deployment runs on one machine. ${drift.value} in the voice seat check.`
      : 'The peer network is off. This deployment runs on one machine.';
    return {
      state: driftBad ? 'attention' : 'off',
      label: 'Single machine',
      tone: driftBad ? 'bad' : 'plain',
      summary,
      rows: buildPeerRows(status, 'Off', 'plain'),
      attention: driftBad,
      networkBad: false,
      driftBad,
    };
  }

  const configured = cleanCount(network.configured);
  const answered = Math.min(configured, cleanCount(network.answered));
  const failedCount = Math.max(0, configured - answered);
  const networkBad = configured === 0 || failedCount > 0;
  const label = configured === 0 ? 'No peers set' : `${answered} / ${configured} answering`;
  const peerWord = configured === 1 ? 'peer' : 'peers';
  let summary;
  if (configured === 0) {
    summary = 'The peer network is on but no peers are set.';
  } else if (networkBad) {
    summary = `${failedCount} of ${configured} configured ${peerWord} did not answer the last check.`;
  } else {
    summary = `All ${configured} configured ${peerWord} answered the last check.`;
  }
  if (driftBad) summary += ` ${drift.value} in the voice seat check.`;
  const attention = networkBad || driftBad;
  return {
    state: attention ? 'attention' : 'up',
    label,
    tone: attention ? 'bad' : 'good',
    summary,
    rows: buildPeerRows(status, label, networkBad ? 'bad' : configured === 0 ? 'plain' : 'good'),
    attention,
    networkBad,
    driftBad,
  };
}

/**
 * @param {StatusSnapshot | null | undefined} status
 * @param {boolean} [failed]
 */
export function statusSummary(status, failed = false) {
  const email = describeEmail(status?.email?.state);
  const peer = peerView(status, failed);
  const peerAttention = Boolean(status && !failed && peer.attention);
  const regionsDown = status ? status.servers.filter((server) => server.state === 'down').length : 0;
  const regionsMissing = status ? Math.max(0, status.totalServers - status.checkedServers) : 0;
  const regionsBad = regionsDown > 0 || regionsMissing > 0;
  const state = failed
    ? 'unknown'
    : !status
      ? 'loading'
      : !status.ok || status.database === 'down' || !email.good
        ? 'down'
        : regionsBad || peerAttention
          ? 'partial'
          : 'up';
  const title =
    state === 'up'
      ? 'All systems operational'
      : state === 'down'
        ? 'Some systems need attention'
        : state === 'partial'
          ? regionsDown > 0
            ? 'A region needs attention'
            : regionsMissing > 0
              ? `${regionsMissing} region${regionsMissing === 1 ? '' : 's'} not checked`
              : peer.driftBad && !peer.networkBad
                ? 'Voice seats need attention'
                : 'A peer needs attention'
          : state === 'unknown'
            ? 'Cannot reach the status API'
            : 'Checking…';
  const detail = status
    ? `Version ${status.version} · checked ${new Date(status.checkedAt).toLocaleTimeString()}${
        regionsBad ? ` · ${status.checkedServers}/${status.totalServers} regions checked` : ''
      }${peerAttention ? ` · ${peer.label}` : ''}`
    : failed
      ? 'Trying again in a minute.'
      : 'One moment.';
  const allChecked = Boolean(
    status && status.totalServers > 0 && status.checkedServers === status.totalServers,
  );
  return { state, title, detail, email, regionsDown, allChecked };
}

/**
 * @param {StatusSnapshot | null | undefined} status
 * @param {boolean} [failed]
 * @returns {StatusRow[]}
 */
export function serviceRows(status, failed = false) {
  const email = describeEmail(status?.email?.state);
  const data = status?.data;
  const peers = peerView(status, failed);
  return [
    {
      id: 'svc-app',
      label: 'App and API',
      value: failed ? 'Unreachable' : status ? 'Operational' : 'Checking…',
      tone: failed ? 'bad' : status ? 'good' : 'plain',
    },
    {
      id: 'svc-db',
      label: 'Database at last start',
      value: status ? (status.database === 'up' ? 'Operational' : 'Outage') : 'Checking…',
      tone: status ? (status.database === 'up' ? 'good' : 'bad') : 'plain',
    },
    {
      id: 'svc-users',
      label: 'Accounts',
      value: data ? String(data.users) : '—',
      tone: 'plain',
    },
    { id: 'svc-guilds', label: 'Servers', value: data ? String(data.guilds) : '—', tone: 'plain' },
    {
      id: 'svc-messages',
      label: 'Messages',
      value: data ? String(data.messages) : '—',
      tone: 'plain',
    },
    {
      id: 'svc-connections',
      label: 'Open connections',
      value: status ? String(status.socket.connections) : '—',
      tone: 'plain',
    },
    {
      id: 'svc-voice',
      label: 'Voice rooms in use',
      value: status ? String(status.voiceRooms) : '—',
      tone: 'plain',
    },
    {
      id: 'svc-peers',
      label: 'Peer network',
      value: failed ? 'Unreachable' : peers.label,
      tone: failed ? 'bad' : peers.tone,
    },
    {
      id: 'svc-email',
      label: 'Sign-in email',
      value: email.value,
      tone: email.good ? 'good' : 'bad',
    },
  ];
}

/** @param {StatusSnapshot | null | undefined} status */
export function regionSummaryText(status) {
  if (!status) return '';
  const lead = status.regionName
    ? `The nearest machine answers you; this one was ${status.regionName}.`
    : 'The nearest machine answers each visitor.';
  const places = status.totalServers === 1 ? 'place' : 'places';
  return `${lead} Checked ${status.checkedServers} of ${status.totalServers} ${places}.`;
}

/** @param {string | number | null | undefined} countsAt */
export function countsText(countsAt) {
  return countsAt ? `Counts last updated ${new Date(countsAt).toLocaleString()}.` : '';
}

/**
 * @param {StatusSnapshot | null | undefined} status
 * @param {{ body: string }} email
 */
export function emailAlertBody(status, email) {
  return `${email.body}${
    status?.email?.lastSend
      ? ` Last try: ${new Date(status.email.lastSend.at).toLocaleString()}.`
      : ''
  }`;
}

/** @param {StatusSnapshot | null | undefined} status */
export function uptimeSentence(status) {
  return status ? `The app has been running for ${formatUptime(status.uptimeSeconds)}.` : '';
}
