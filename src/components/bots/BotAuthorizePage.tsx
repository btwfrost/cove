import { useEffect, useState, type FormEvent } from 'react';
import { Bot, Server, TriangleAlert } from 'lucide-react';
import { api } from '../../lib/api';
import type { OAuthAuthorizeInfo } from '../../lib/api/bots';

/** Where a server manager approves a bot install and gets sent back to the app. */
export function BotAuthorizePage() {
  const [info, setInfo] = useState<OAuthAuthorizeInfo | null>(null);
  const [guildId, setGuildId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    const params = new URLSearchParams(window.location.search);
    const query: Record<string, string> = {};
    for (const key of ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'guild_id']) {
      const value = params.get(key);
      if (value !== null) query[key] = value;
    }
    api
      .oauthInfo(query)
      .then((data) => {
        if (!alive) return;
        setInfo(data);
        setGuildId(data.guildId ?? data.guilds[0]?.id ?? '');
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : 'Could not load this install request.');
      });
    return () => {
      alive = false;
    };
  }, []);

  async function approve(event: FormEvent) {
    event.preventDefault();
    if (!info || busy) return;
    if (!guildId) {
      setError('Pick a server first.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.oauthApprove({
        clientId: info.bot.id,
        guildId,
        scopes: info.scopes,
        redirectUri: info.redirectUri,
        state: info.state,
      });
      window.location.assign(result.redirectUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the bot.');
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-ink-900 text-slate-100">
      <header className="border-b border-white/10 px-5 py-4">
        <div className="mx-auto flex max-w-xl items-center justify-between">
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
      <main className="mx-auto max-w-xl space-y-5 px-5 py-8">
        {!info && !error ? (
          <p className="text-sm text-slate-400">Loading this install request...</p>
        ) : null}
        {error ? (
          <p className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-200">
            <TriangleAlert size={16} className="mt-0.5 shrink-0" />
            {error}
          </p>
        ) : null}
        {info ? (
          <form onSubmit={approve} className="space-y-5 rounded-lg border border-white/10 bg-ink-850 p-5">
            <div className="flex items-start gap-3">
              {info.bot.avatarUrl ? (
                <img src={info.bot.avatarUrl} alt="" className="h-14 w-14 rounded-full object-cover" />
              ) : (
                <span className="grid h-14 w-14 shrink-0 place-items-center rounded-full bg-tide-500/30 text-lg font-bold text-tide-200">
                  {info.bot.displayName.slice(0, 1).toUpperCase()}
                </span>
              )}
              <div className="min-w-0">
                <h1 className="text-2xl font-bold">Add {info.bot.displayName}</h1>
                <p className="text-sm text-slate-400">@{info.bot.username}</p>
                {info.bot.bio ? <p className="mt-1 text-sm text-slate-300">{info.bot.bio}</p> : null}
              </div>
            </div>
            <div>
              <h2 className="text-xs font-bold uppercase tracking-[0.02em] text-slate-400">
                This bot will be able to:
              </h2>
              <ul className="mt-2 space-y-1.5 text-sm text-slate-300">
                <li>Join the server you pick.</li>
                {info.bot.scopes.includes('read') ? (
                  <li>Read messages in channels it can view.</li>
                ) : null}
                {info.bot.scopes.includes('write') ? (
                  <li>Post messages and answer interactions.</li>
                ) : null}
                {info.scopes.includes('commands') ? (
                  <li>Register slash commands that people in the server can use.</li>
                ) : null}
              </ul>
            </div>
            <label className="block text-xs text-slate-400">
              Server
              <select
                value={guildId}
                onChange={(event) => setGuildId(event.target.value)}
                className="mt-1 block w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-white outline-none focus:border-tide-500/60"
              >
                {info.guilds.length === 0 ? <option value="">No servers you manage</option> : null}
                {info.guilds.map((guild) => (
                  <option key={guild.id} value={guild.id}>
                    {guild.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={busy || !guildId}
                className="flex items-center gap-2 rounded-[4px] bg-tide-500 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
              >
                <Server size={15} /> Add to server
              </button>
              <a href="/app" className="text-sm text-slate-400 hover:text-white">
                Cancel
              </a>
            </div>
          </form>
        ) : null}
      </main>
    </div>
  );
}
