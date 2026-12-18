import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Bot,
  Check,
  Copy,
  Globe,
  KeyRound,
  Link2,
  Pencil,
  Plus,
  Server,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { api } from '../../lib/api';
import { useApp } from '../../lib/store';
import { BotDirectoryEditor } from './BotDirectoryEditor';
import { BotOAuthEditor } from './BotOAuthEditor';
import { BotProfileEditor } from './BotProfileEditor';
import { BotQuickStart } from './quickStart';
import type { BotServer, DeveloperBot, Listing } from './types';

function timeAgo(at: number) {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function BotsPage() {
  const user = useApp((state) => state.user);
  const [bots, setBots] = useState<DeveloperBot[]>([]);
  const [servers, setServers] = useState<BotServer[]>([]);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [canRead, setCanRead] = useState(true);
  const [canWrite, setCanWrite] = useState(true);
  const [intentMessages, setIntentMessages] = useState(true);
  const [intentInteractions, setIntentInteractions] = useState(true);
  const [token, setToken] = useState<{ bot: string; value: string } | null>(null);
  const [clientSecret, setClientSecret] = useState<{ bot: string; value: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [directoryFor, setDirectoryFor] = useState<string | null>(null);
  const [oauthFor, setOauthFor] = useState<string | null>(null);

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

  async function create(event: FormEvent) {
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
      const intents = (intentMessages ? 1 : 0) | (intentInteractions ? 2 : 0);
      const result = await api.createBot(name, username, scopes, intents);
      setBots((list) => [...list, result.bot]);
      setToken({ bot: result.bot.id, value: result.token });
      setClientSecret({ bot: result.bot.id, value: result.clientSecret });
      setName('');
      setUsername('');
      setNotice('Bot created. Copy the token and client secret now: they are shown only once.');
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
      if (clientSecret?.bot === bot.id) setClientSecret(null);
      if (oauthFor === bot.id) setOauthFor(null);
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

  async function copySecret() {
    if (!clientSecret) return;
    await navigator.clipboard.writeText(clientSecret.value);
    setSecretCopied(true);
    setTimeout(() => setSecretCopied(false), 1600);
  }

  return (
    <div className="min-h-screen bg-ink-900 text-slate-100">
      <header className="border-b border-white/10 px-5 py-4">
        <div className="mx-auto flex max-w-4xl items-center justify-between">
          <a href="/app" className="flex items-center gap-2 text-lg font-bold">
            <span className="grid h-8 w-8 place-items-center rounded-lg bg-tide-500 text-white">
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

        <section className="rounded-lg border border-white/10 bg-ink-850 p-4">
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
              className="rounded-[4px] bg-tide-500 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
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
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={intentMessages}
                onChange={(event) => setIntentMessages(event.target.checked)}
                className="accent-tide-500"
              />
              Gateway messages
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={intentInteractions}
                onChange={(event) => setIntentInteractions(event.target.checked)}
                className="accent-tide-500"
              />
              Gateway interactions
            </label>
          </div>
          <p className="mt-2 text-xs text-slate-400">
            3 to 24 letters, numbers, dots, dashes or underscores.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Your bots</h2>
          {bots.length === 0 ? (
            <p className="rounded-lg border border-dashed border-white/10 px-4 py-8 text-center text-sm text-slate-400">
              No bots yet. Make one above.
            </p>
          ) : null}
          {bots.map((bot) => (
            <article key={bot.id} className="rounded-lg border border-white/10 bg-ink-850 p-4">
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
                    onClick={() => setOauthFor(oauthFor === bot.id ? null : bot.id)}
                    disabled={busy}
                    className="flex items-center gap-1 rounded-lg border border-white/10 px-2.5 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50"
                  >
                    <Link2 size={13} /> OAuth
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

              {oauthFor === bot.id ? (
                <BotOAuthEditor
                  bot={bot}
                  onCancel={() => setOauthFor(null)}
                  onSecret={() =>
                    setBots((list) =>
                      list.map((item) =>
                        item.id === bot.id
                          ? { ...item, oauth: { ...item.oauth, hasSecret: true } }
                          : item,
                      ),
                    )
                  }
                  onSaved={(updated, message) => {
                    setBots((list) =>
                      list.map((item) =>
                        item.id === updated.id
                          ? { ...item, ...updated, servers: updated.servers ?? item.servers }
                          : item,
                      ),
                    );
                    setNotice(message);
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

              {clientSecret?.bot === bot.id ? (
                <div className="mt-3 rounded-lg border border-tide-500/40 bg-tide-500/5 p-3">
                  <p className="text-xs text-slate-400">
                    This client secret is shown once. Store it like a password.
                  </p>
                  <div className="mt-2 flex gap-2">
                    <code className="min-w-0 flex-1 truncate rounded bg-black/30 px-2 py-1.5 font-mono text-xs">
                      {clientSecret.value}
                    </code>
                    <button
                      onClick={copySecret}
                      className="flex shrink-0 items-center gap-1 rounded border border-white/10 px-2 text-xs hover:bg-white/5"
                    >
                      {secretCopied ? <Check size={13} /> : <Copy size={13} />}
                      {secretCopied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>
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

        <BotQuickStart />
      </main>
    </div>
  );
}
