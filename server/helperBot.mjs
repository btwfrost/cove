// The small Cove helper that answers commands in the chat.
//
// It runs inside the app process on one machine, so it costs no extra Fly
// Machine. A user-made bot still runs wherever its owner runs it; this one is
// the built-in example that keeps `!help` working on the live site.
import WebSocket from 'ws';

const COMMANDS = ['!ping', '!help', '!roll', '!coin', '!8ball', '!hello'];

function replyFor(content) {
  const text = content.trim();
  if (!text.startsWith('!')) return null;
  const [raw = '', ...rest] = text.split(/\s+/);
  const command = raw.toLowerCase();
  if (command === '!ping') return 'pong';
  if (command === '!hello') return 'Hello! Try !help.';
  if (command === '!help') return `Commands: ${COMMANDS.join(', ')}.`;
  if (command === '!coin') return Math.random() < 0.5 ? 'Heads' : 'Tails';
  if (command === '!roll') {
    const asked = Number(rest[0]);
    const sides = Number.isFinite(asked) && asked >= 2 && asked <= 1000 ? Math.floor(asked) : 100;
    return `${Math.floor(Math.random() * sides) + 1} (1-${sides})`;
  }
  if (command === '!8ball') {
    const answers = [
      'Yes.',
      'No.',
      'Maybe.',
      'Ask again later.',
      'It looks likely.',
      'I would not count on it.',
      'Definitely.',
      'Not today.',
    ];
    return answers[Math.floor(Math.random() * answers.length)];
  }
  return null;
}

/** True on the chosen production machine, or on a local run with COVE_HELPER=1. */
export function helperBotWanted(env = process.env) {
  return env.COVE_HELPER === '1' || env.FLY_REGION === 'iad';
}

/**
 * Starts the helper only where it is wanted: one region in production (iad),
 * or a local run with COVE_HELPER=1. Without a token it does nothing.
 */
export function startHelperBot({ port }) {
  const token = String(process.env.COVE_HELPER_TOKEN ?? '').trim();
  if (!token) return;
  if (!helperBotWanted()) return;

  const base = `http://127.0.0.1:${port}`;
  const socketUrl = `ws://127.0.0.1:${port}/ws`;
  let stopped = false;
  let botId = '';
  let socket = null;
  let retry = null;

  async function loadBot() {
    try {
      const response = await fetch(`${base}/api/bot/me`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) return false;
      const data = await response.json();
      botId = String(data?.bot?.id ?? '');
      return Boolean(botId);
    } catch {
      return false;
    }
  }

  async function say(channelId, content) {
    try {
      const response = await fetch(`${base}/api/bot/channels/${channelId}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ content }),
      });
      if (!response.ok) {
        console.error('[helper] reply failed', response.status);
      }
    } catch (error) {
      console.error('[helper] reply', error.message);
    }
  }

  function connect() {
    socket = new WebSocket(socketUrl, { headers: { authorization: `Bearer ${token}` } });
    socket.on('open', () => console.log('[helper] connected'));
    socket.on('message', (raw) => {
      let event;
      try {
        event = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (event.type !== 'message:create') return;
      const message = event.message;
      if (!message?.channelId || message.authorId === botId) return;
      const text = String(message.content ?? '');
      if (text.length > 500) return;
      const reply = replyFor(text);
      if (reply) void say(message.channelId, reply);
    });
    socket.on('close', () => {
      if (!stopped) retry = setTimeout(connect, 3000);
    });
    socket.on('error', () => {
      /* close follows and schedules the retry */
    });
  }

  void loadBot().then((ready) => {
    if (!ready || stopped) return;
    connect();
  });

  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    socket?.close();
  };
}
