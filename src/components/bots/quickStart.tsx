const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

const WS_EXAMPLE = `import WebSocket from 'ws';

const ws = new WebSocket('${WS_URL}', {
  headers: { authorization: 'Bearer ' + token },
});

ws.on('message', (raw) => {
  const data = JSON.parse(String(raw));
  if (data.type !== 'message:create') return;
  console.log(data.author.displayName, data.message.content);
});`;

const EXAMPLE = `const token = 'cove_...'; // shown once
const base = location.origin + '/api/bot';

// What servers is the bot in?
const guilds = await fetch(base + '/guilds', {
  headers: { authorization: 'Bearer ' + token },
}).then((r) => r.json());

// Read and reply
const { messages } = await fetch(
  base + '/channels/' + channelId + '/messages?after=' + lastSeen,
  { headers: { authorization: 'Bearer ' + token } },
).then((r) => r.json());

for (const m of messages) {
  if (m.content === '!ping') {
    await fetch(base + '/channels/' + m.channelId + '/messages', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ content: 'pong' }),
    });
  }
}`;

/** The API quick start, socket example and rules at the bottom of the bots page. */
export function BotQuickStart() {
  return (
    <>
      <section className="rounded-lg border border-white/10 bg-ink-850 p-4">
        <h2 className="text-sm font-semibold">Quick start</h2>
        <p className="mt-1 text-xs text-slate-400">
          The bot API is HTTPS + JSON. Every call sends{' '}
          <code className="text-white">Authorization: Bearer &lt;token&gt;</code>. There is no
          gateway and no library to install. A bot can read its servers and channels, read new
          messages, and send messages. Poll every few seconds, or keep a WebSocket open for
          events as they happen.
        </p>
        <pre className="mt-3 overflow-x-auto rounded-lg bg-black/40 p-3 text-[11px] leading-relaxed text-slate-200">
          <code>{EXAMPLE}</code>
        </pre>
        <h3 className="mt-4 text-xs font-semibold text-slate-200">Live events</h3>
        <p className="mt-1 text-xs text-slate-400">
          Connect to <code className="text-white">{WS_URL}?token=&lt;token&gt;</code>{' '}
          and read <code className="text-white">message:create</code> events. The socket needs the
          read scope. A bot socket only gets events for servers and channels it can see.
        </p>
        <pre className="mt-2 overflow-x-auto rounded-lg bg-black/40 p-3 text-[11px] leading-relaxed text-slate-200">
          <code>{WS_EXAMPLE}</code>
        </pre>
        <div className="mt-3 grid gap-1 text-xs text-slate-400">
          <p><code className="text-white">GET /api/bot/me</code> — the bot profile and its servers</p>
          <p><code className="text-white">PATCH /api/bot/me</code> — set <code>{'{ displayName, bio, avatarMediaId, bannerMediaId }'}</code></p>
          <p><code className="text-white">POST /api/bot/media?kind=bot-avatar</code> — raw image bytes; returns a media id</p>
          <p><code className="text-white">GET /api/bot/guilds</code> — servers it is in</p>
          <p><code className="text-white">GET /api/bot/guilds/:id/channels</code> — channels it can see</p>
          <p><code className="text-white">GET /api/bot/channels/:id/messages?after=MS</code> — new messages</p>
          <p><code className="text-white">POST /api/bot/channels/:id/messages</code> — send <code>{'{ content }'}</code></p>
        </div>
      </section>

      <section className="rounded-lg border border-white/10 bg-ink-850 p-4">
        <h2 className="text-sm font-semibold">Rules for bots</h2>
        <ul className="mt-2 space-y-1 text-xs leading-relaxed text-slate-400">
          <li>Follow the server rules and the Cove rules.</li>
          <li>No spam, scams, harassment or illegal content.</li>
          <li>The owner is responsible for what the bot says and does.</li>
          <li>Keep the token private. A leaked token can post as the bot and change its profile.</li>
          <li>Use Edit profile to set the picture, banner, name and bio. The same fields work through the bot API.</li>
          <li>Bots that break the rules are removed. Report a bot message from its menu.</li>
        </ul>
        <a href="/rules" className="mt-3 inline-block text-xs text-tide-300 hover:text-tide-200">
          Read the full rules
        </a>
      </section>

      <p className="text-center text-xs text-slate-400">
        Keep tokens private. Delete a bot to revoke every token it has.
      </p>
    </>
  );
}
