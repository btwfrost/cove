import { useCallback, useEffect, useState } from 'react';
import {
  Bot,
  Check,
  Copy,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Pencil,
  Plus,
  Server,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../lib/store';

type BotServer = { id: string; name: string };

export type DeveloperBot = {
  id: string;
  username: string;
  displayName: string;
  avatarColor: string;
  avatarUrl: string | null;
  bannerUrl: string | null;
  bio: string | null;
  ownerId: string;
  createdAt: number;
  servers: BotServer[];
  scopes: string[];
};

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

function timeAgo(at: number) {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Discord-style profile editor for one bot: picture, banner, name and bio. */
function BotProfileEditor({
  bot,
  onSave,
  onCancel,
}: {
  bot: DeveloperBot;
  onSave: (bot: DeveloperBot) => void;
  onCancel: () => void;
}) {
  const [displayName, setDisplayName] = useState(bot.displayName);
  const [bio, setBio] = useState(bot.bio ?? '');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(bot.avatarUrl);
  const [bannerUrl, setBannerUrl] = useState<string | null>(bot.bannerUrl);
  const [avatarMediaId, setAvatarMediaId] = useState<string | null | undefined>(undefined);
  const [bannerMediaId, setBannerMediaId] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function upload(kind: 'bot-avatar' | 'bot-banner', file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.uploadImage(file, kind);
      if (kind === 'bot-avatar') {
        setAvatarMediaId(result.media.id);
        setAvatarUrl(result.media.url);
      } else {
        setBannerMediaId(result.media.id);
        setBannerUrl(result.media.url);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not upload that picture.');
    } finally {
      setBusy(false);
    }
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await api.updateBot(bot.id, {
        displayName: displayName.trim(),
        bio,
        ...(avatarMediaId !== undefined ? { avatarMediaId } : {}),
        ...(bannerMediaId !== undefined ? { bannerMediaId } : {}),
      });
      onSave(result.bot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the bot profile.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="mt-4 overflow-hidden rounded-xl border border-tide-500/30 bg-black/20">
      <div
        className="relative h-24 bg-gradient-to-r from-tide-500/25 via-ink-700 to-indigo-500/20"
        style={
          bannerUrl
            ? { backgroundImage: `url(${bannerUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }
            : undefined
        }
      >
        <div className="absolute bottom-3 left-4 flex items-end gap-3">
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt=""
              className="h-16 w-16 rounded-full border-4 border-ink-900 object-cover"
            />
          ) : (
            <span
              className="grid h-16 w-16 place-items-center rounded-full border-4 border-ink-900 text-xl font-bold text-white"
              style={{ background: bot.avatarColor }}
            >
              {displayName.slice(0, 1).toUpperCase() || 'B'}
            </span>
          )}
        </div>
      </div>

      <div className="space-y-3 p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/5">
            <ImageIcon size={14} /> Change picture
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="sr-only"
              onChange={(event) => void upload('bot-avatar', event.target.files?.[0])}
              disabled={busy}
            />
          </label>
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-white/10 px-3 py-2 text-xs text-slate-300 hover:bg-white/5">
            <ImageIcon size={14} /> Change banner
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="sr-only"
              onChange={(event) => void upload('bot-banner', event.target.files?.[0])}
              disabled={busy}
            />
          </label>
        </div>
        {(avatarUrl || bannerUrl) && (
          <div className="flex flex-wrap gap-3 text-xs text-slate-400">
            {avatarUrl ? (
              <button
                type="button"
                onClick={() => {
                  setAvatarMediaId(null);
                  setAvatarUrl(null);
                }}
                className="hover:text-red-300"
              >
                Remove picture
              </button>
            ) : null}
            {bannerUrl ? (
              <button
                type="button"
                onClick={() => {
                  setBannerMediaId(null);
                  setBannerUrl(null);
                }}
                className="hover:text-red-300"
              >
                Remove banner
              </button>
            ) : null}
          </div>
        )}

        <label className="block text-xs text-slate-400">
          Display name
          <input
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            maxLength={40}
            className="mt-1 block w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-white outline-none focus:border-tide-500/60"
          />
        </label>
        <label className="block text-xs text-slate-400">
          Bio <span className="text-slate-500">({bio.length}/190)</span>
          <textarea
            value={bio}
            onChange={(event) => setBio(event.target.value.slice(0, 190))}
            rows={3}
            placeholder="What does this bot do?"
            className="mt-1 block w-full resize-y rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-white outline-none focus:border-tide-500/60"
          />
        </label>
        {error ? (
          <p className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" />
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="flex items-center gap-1 rounded-lg border border-white/10 px-3 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50"
          >
            <X size={13} /> Cancel
          </button>
          <button
            disabled={busy || !displayName.trim()}
            className="rounded-lg bg-tide-500 px-4 py-1.5 text-xs font-semibold text-ink-900 disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Save profile'}
          </button>
        </div>
      </div>
    </form>
  );
}

type Listing = { description: string; listed: boolean };

/** The directory switch for one bot. The description is public, so keep it short. */
function BotDirectoryEditor({
  bot,
  current,
  onSaved,
  onCancel,
}: {
  bot: DeveloperBot;
  current?: Listing;
  onSaved: (entry: Listing) => void;
  onCancel: () => void;
}) {
  const [description, setDescription] = useState(current?.description ?? '');
  const [listed, setListed] = useState(current?.listed ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (listed && !description.trim()) {
      setError('Write a description before you list this bot.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.setBotListing(bot.id, {
        description: description.trim(),
        listed,
      });
      onSaved({ description: result.bot.description, listed: result.bot.listed });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the listing.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={save}
      className="mt-3 rounded-xl border border-tide-500/30 bg-black/20 p-3"
    >
      <p className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
        <Globe size={13} /> Public bot directory
      </p>
      <label className="mt-2 block text-xs text-slate-400">
        What does it do?{' '}
        <span className="text-slate-500">({description.length}/200)</span>
        <textarea
          value={description}
          onChange={(event) => setDescription(event.target.value.slice(0, 200))}
          rows={2}
          maxLength={200}
          placeholder="Replies to !ping with pong."
          className="mt-1 block w-full resize-y rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-white outline-none focus:border-tide-500/60"
        />
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-slate-400">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={listed}
            onChange={(event) => setListed(event.target.checked)}
            disabled={busy}
            className="accent-tide-500"
          />
          List in the public directory
        </label>
        <a
          href="/bots/directory"
          target="_blank"
          rel="noreferrer"
          className="text-tide-300 hover:text-tide-200"
        >
          See the directory
        </a>
      </div>
      {listed && !description.trim() ? (
        <p className="mt-1 text-xs text-amber-300">Write a description before you list it.</p>
      ) : null}
      {error ? <p className="mt-2 text-xs text-red-300">{error}</p> : null}
      <div className="mt-2 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="rounded-lg border border-white/10 px-3 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          disabled={busy || (listed && !description.trim())}
          className="rounded-lg bg-tide-500 px-4 py-1.5 text-xs font-semibold text-ink-900 disabled:opacity-50"
        >
          {busy ? 'Saving…' : 'Save listing'}
        </button>
      </div>
    </form>
  );
}

export function BotsPage() {
  const user = useApp((state) => state.user);
  const [bots, setBots] = useState<DeveloperBot[]>([]);
  const [servers, setServers] = useState<BotServer[]>([]);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [canRead, setCanRead] = useState(true);
  const [canWrite, setCanWrite] = useState(true);
  const [token, setToken] = useState<{ bot: string; value: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [directoryFor, setDirectoryFor] = useState<string | null>(null);

  const load = useCallback(async () => {
    const data = await api.developerBots();
    setBots(data.bots);
    setServers(data.servers);
  }, []);

  useEffect(() => {
    load().catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not load bots.'));
  }, [load]);

  // The listing state lives on the bots table, so read it once for the switch.
  useEffect(() => {
    let alive = true;
    fetch('/api/bots/listing', { credentials: 'same-origin' })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { listings?: Array<{ id: string; description?: string; listed?: boolean }> } | null) => {
        if (!alive || !Array.isArray(data?.listings)) return;
        const next: Record<string, Listing> = {};
        for (const entry of data.listings) {
          next[entry.id] = {
            description: entry.description ?? '',
            listed: Boolean(entry.listed),
          };
        }
        setListings(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  async function create(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    const scopes = [canRead ? 'read' : null, canWrite ? 'write' : null].filter(
      (one): one is string => Boolean(one),
    );
    if (!scopes.length) {
      setError('Pick at least one scope.');
      setBusy(false);
      return;
    }
    try {
      const result = await api.createBot(name, username, scopes);
      setBots((list) => [...list, result.bot]);
      setToken({ bot: result.bot.id, value: result.token });
      setName('');
      setUsername('');
      setNotice('Bot created. Copy the token now: it is shown only once.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the bot.');
    } finally {
      setBusy(false);
    }
  }

  async function rotate(bot: DeveloperBot) {
    if (!confirm(`Make a new token for ${bot.displayName}? The old token stops working.`)) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.rotateBotToken(bot.id);
      setToken({ bot: bot.id, value: result.token });
      setNotice('New token made. The old one no longer works.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not make a token.');
    } finally {
      setBusy(false);
    }
  }

  async function remove(bot: DeveloperBot) {
    if (
      !confirm(
        `Delete ${bot.displayName}? Its token stops and it leaves its servers. Old messages stay with its name. This cannot be undone.`,
      )
    )
      return;
    setBusy(true);
    setError('');
    try {
      await api.deleteBot(bot.id);
      setBots((list) => list.filter((item) => item.id !== bot.id));
      if (token?.bot === bot.id) setToken(null);
      setNotice('Bot deleted.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the bot.');
    } finally {
      setBusy(false);
    }
  }

  async function addTo(bot: DeveloperBot, guildId: string) {
    if (!guildId) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.addBotToServer(bot.id, guildId);
      setBots((list) =>
        list.map((item) => (item.id === bot.id ? { ...item, servers: result.servers } : item)),
      );
      setNotice(`${bot.displayName} joined the server.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the bot.');
    } finally {
      setBusy(false);
    }
  }

  async function removeFrom(bot: DeveloperBot, guildId: string) {
    setBusy(true);
    setError('');
    try {
      const result = await api.removeBotFromServer(bot.id, guildId);
      setBots((list) =>
        list.map((item) => (item.id === bot.id ? { ...item, servers: result.servers } : item)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the bot.');
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!token) return;
    await navigator.clipboard.writeText(token.value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  }

  return (
    <div className="min-h-screen bg-ink-900 text-slate-100">
      <header className="border-b border-white/10 px-5 py-4">
        <div className="mx-auto flex max-w-4xl items-center justify-between">
          <a href="/app" className="flex items-center gap-2 text-lg font-bold">
            <span className="grid h-8 w-8 place-items-center rounded-lg bg-tide-500 text-ink-900">
              <Bot size={18} />
            </span>
            Cove bots
          </a>
          <a href="/app" className="text-sm text-slate-400 hover:text-white">
            Back to the app
          </a>
        </div>
      </header>

      <main className="mx-auto max-w-4xl space-y-6 px-5 py-8">
        <section>
          <h1 className="text-2xl font-bold">Make a bot for your server</h1>
          <p className="mt-2 max-w-2xl text-sm text-slate-400">
            A bot is its own account. You give it a name, put it in a server you run, and your
            code talks to Cove with a token. Signed in as <b>@{user?.username ?? 'you'}</b>.
          </p>
        </section>

        {error ? (
          <p className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-200">
            <TriangleAlert size={16} className="mt-0.5 shrink-0" />
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-200">
            {notice}
          </p>
        ) : null}

        <section className="rounded-xl border border-white/10 bg-ink-850 p-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Plus size={16} /> New bot
          </h2>
          <form onSubmit={create} className="mt-3 flex flex-wrap items-end gap-3">
            <label className="min-w-[180px] flex-1 text-xs text-slate-400">
              Name
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={40}
                placeholder="Cove Helper"
                className="mt-1 block w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 text-sm text-white outline-none focus:border-tide-500/60"
              />
            </label>
            <label className="min-w-[180px] flex-1 text-xs text-slate-400">
              Username
              <input
                value={username}
                onChange={(event) => setUsername(event.target.value.toLowerCase())}
                maxLength={24}
                placeholder="cove_helper"
                className="mt-1 block w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 text-sm text-white outline-none focus:border-tide-500/60"
              />
            </label>
            <button
              disabled={busy || !name.trim() || !username.trim()}
              className="rounded-lg bg-tide-500 px-4 py-2 text-sm font-semibold text-ink-900 disabled:opacity-50"
            >
              Create bot
            </button>
          </form>
          <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-slate-400">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={canRead}
                onChange={(event) => setCanRead(event.target.checked)}
                className="accent-tide-500"
              />
              Read messages
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={canWrite}
                onChange={(event) => setCanWrite(event.target.checked)}
                className="accent-tide-500"
              />
              Send messages
            </label>
          </div>
          <p className="mt-2 text-xs text-slate-400">
            3 to 24 letters, numbers, dots, dashes or underscores.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Your bots</h2>
          {bots.length === 0 ? (
            <p className="rounded-xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-slate-400">
              No bots yet. Make one above.
            </p>
          ) : null}
          {bots.map((bot) => (
            <article key={bot.id} className="rounded-xl border border-white/10 bg-ink-850 p-4">
              <div className="flex flex-wrap items-center gap-3">
                {bot.avatarUrl ? (
                  <img
                    src={bot.avatarUrl}
                    alt=""
                    className="h-10 w-10 shrink-0 rounded-full object-cover"
                  />
                ) : (
                  <span
                    className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-sm font-bold text-white"
                    style={{ background: bot.avatarColor }}
                  >
                    {bot.displayName.slice(0, 1).toUpperCase()}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 truncate text-sm font-semibold">
                    {bot.displayName}
                    <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-slate-400">
                      BOT
                    </span>
                    {listings[bot.id]?.listed ? (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-emerald-300">
                        LISTED
                      </span>
                    ) : null}
                  </p>
                  <p className="truncate text-xs text-slate-400">
                    @{bot.username} · made {timeAgo(bot.createdAt)}
                  </p>
                  {bot.bio ? (
                    <p className="mt-1 line-clamp-2 max-w-xl text-xs text-slate-300">{bot.bio}</p>
                  ) : null}
                  <div className="mt-1 flex gap-1">
                    {(bot.scopes ?? ['read', 'write']).map((scope) => (
                      <span
                        key={scope}
                        className="rounded bg-tide-500/10 px-1.5 py-0.5 text-[10px] font-medium text-tide-300"
                      >
                        {scope === 'read' ? 'Read' : 'Write'}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={() => setEditingId(editingId === bot.id ? null : bot.id)}
                    disabled={busy}
                    className="flex items-center gap-1 rounded-lg border border-white/10 px-2.5 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50"
                  >
                    <Pencil size={13} /> Edit profile
                  </button>
                  <button
                    onClick={() => setDirectoryFor(directoryFor === bot.id ? null : bot.id)}
                    disabled={busy}
                    className="flex items-center gap-1 rounded-lg border border-white/10 px-2.5 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50"
                  >
                    <Globe size={13} /> Directory
                  </button>
                  <button
                    onClick={() => rotate(bot)}
                    disabled={busy}
                    className="flex items-center gap-1 rounded-lg border border-white/10 px-2.5 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50"
                  >
                    <KeyRound size={13} /> New token
                  </button>
                  <button
                    onClick={() => remove(bot)}
                    disabled={busy}
                    className="flex items-center gap-1 rounded-lg border border-red-500/30 px-2.5 py-1.5 text-xs text-red-300 hover:bg-red-500/10 disabled:opacity-50"
                  >
                    <Trash2 size={13} /> Delete
                  </button>
                </div>
              </div>

              {editingId === bot.id ? (
                <BotProfileEditor
                  bot={bot}
                  onCancel={() => setEditingId(null)}
                  onSave={(updated) => {
                    setBots((list) =>
                      list.map((item) =>
                        item.id === updated.id
                          ? { ...item, ...updated, servers: updated.servers ?? item.servers }
                          : item,
                      ),
                    );
                    setEditingId(null);
                    setNotice('Bot profile updated.');
                  }}
                />
              ) : null}

              {directoryFor === bot.id ? (
                <BotDirectoryEditor
                  bot={bot}
                  current={listings[bot.id]}
                  onCancel={() => setDirectoryFor(null)}
                  onSaved={(entry) => {
                    setListings((current) => ({ ...current, [bot.id]: entry }));
                    setDirectoryFor(null);
                    setNotice(
                      entry.listed
                        ? 'Bot listed in the public directory.'
                        : 'Bot removed from the public directory.',
                    );
                  }}
                />
              ) : null}

              {token?.bot === bot.id ? (
                <div className="mt-3 rounded-lg border border-tide-500/40 bg-tide-500/5 p-3">
                  <p className="text-xs text-slate-400">
                    This token is shown once. Store it like a password.
                  </p>
                  <div className="mt-2 flex gap-2">
                    <code className="min-w-0 flex-1 truncate rounded bg-black/30 px-2 py-1.5 font-mono text-xs">
                      {token.value}
                    </code>
                    <button
                      onClick={copy}
                      className="flex shrink-0 items-center gap-1 rounded border border-white/10 px-2 text-xs hover:bg-white/5"
                    >
                      {copied ? <Check size={13} /> : <Copy size={13} />}
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-white/5 pt-3">
                <span className="flex items-center gap-1 text-xs text-slate-400">
                  <Server size={13} /> Servers:
                </span>
                {bot.servers.length === 0 ? (
                  <span className="text-xs text-slate-400">none yet</span>
                ) : (
                  bot.servers.map((server) => (
                    <span
                      key={server.id}
                      className="flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-xs"
                    >
                      {server.name}
                      <button
                        onClick={() => removeFrom(bot, server.id)}
                        title="Remove from server"
                        className="text-slate-400 hover:text-red-300"
                      >
                        ×
                      </button>
                    </span>
                  ))
                )}
                <div className="ml-auto flex items-center gap-2">
                  <select
                    defaultValue=""
                    onChange={(event) => {
                      void addTo(bot, event.target.value);
                      event.target.value = '';
                    }}
                    disabled={busy || servers.length === 0}
                    className="rounded-lg border border-white/10 bg-ink-850 px-2 py-1.5 text-xs disabled:opacity-50"
                  >
                    <option value="" disabled>
                      Add to a server…
                    </option>
                    {servers.map((server) => (
                      <option key={server.id} value={server.id}>
                        {server.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </article>
          ))}
        </section>

        <section className="rounded-xl border border-white/10 bg-ink-850 p-4">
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

        <section className="rounded-xl border border-white/10 bg-ink-850 p-4">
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
      </main>
    </div>
  );
}
