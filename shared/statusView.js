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
 * @property {string | number} checkedAt
 */

/** @param {string | undefined} state */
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

/**
 * @param {StatusSnapshot | null | undefined} status
 * @param {boolean} [failed]
 */
export function statusSummary(status, failed = false) {
  const email = describeEmail(status?.email?.state);
  const regionsDown = status ? status.servers.filter((server) => server.state === 'down').length : 0;
  const regionsMissing = status ? Math.max(0, status.totalServers - status.checkedServers) : 0;
  const regionsBad = regionsDown > 0 || regionsMissing > 0;
  const state = failed
    ? 'unknown'
    : !status
      ? 'loading'
      : !status.ok || status.database === 'down' || !email.good
        ? 'down'
        : regionsBad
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
            : `${regionsMissing} region${regionsMissing === 1 ? '' : 's'} not checked`
          : state === 'unknown'
            ? 'Cannot reach the status API'
            : 'Checking…';
  const detail = status
    ? `Version ${status.version} · checked ${new Date(status.checkedAt).toLocaleTimeString()}${
        regionsBad ? ` · ${status.checkedServers}/${status.totalServers} regions checked` : ''
      }`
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
 * @returns {{ id: string, label: string, value: string, tone: Tone }[]}
 */
export function serviceRows(status, failed = false) {
  const email = describeEmail(status?.email?.state);
  const data = status?.data;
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
  return `${lead} Checked ${status.checkedServers} of ${status.totalServers} places.`;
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
