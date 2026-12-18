import { useState, type FormEvent } from 'react';
import { Check, Copy, KeyRound, TriangleAlert } from 'lucide-react';
import { api } from '../../lib/api';
import type { DeveloperBot } from './types';

/** OAuth2 install settings: client id, redirect URIs, secret and install link. */
export function BotOAuthEditor({
  bot,
  onSaved,
  onSecret,
  onCancel,
}: {
  bot: DeveloperBot;
  onSaved: (bot: DeveloperBot, notice: string) => void;
  onSecret: () => void;
  onCancel: () => void;
}) {
  const [uris, setUris] = useState(bot.oauth.redirectUris.join('\n'));
  const [messagesIntent, setMessagesIntent] = useState((bot.intents & 1) !== 0);
  const [interactionsIntent, setInteractionsIntent] = useState((bot.intents & 2) !== 0);
  const [secret, setSecret] = useState('');
  const [copied, setCopied] = useState<'secret' | 'link' | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const list = uris
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const result = await api.updateBotOAuth(bot.id, list);
      const intents = (messagesIntent ? 1 : 0) | (interactionsIntent ? 2 : 0);
      const intentResult = await api.updateBotIntents(bot.id, intents);
      onSaved(
        {
          ...bot,
          ...result.bot,
          ...intentResult.bot,
          servers: bot.servers,
        },
        'OAuth redirect URIs and gateway intents saved.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the OAuth settings.');
    } finally {
      setBusy(false);
    }
  }

  async function rotateSecret() {
    if (!confirm(`Make a new client secret for ${bot.displayName}? The old secret stops working for token requests.`)) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.rotateBotSecret(bot.id);
      setSecret(result.clientSecret);
      onSecret();
      setCopied('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not make a client secret.');
    } finally {
      setBusy(false);
    }
  }

  async function copy(value: string, which: 'secret' | 'link') {
    await navigator.clipboard.writeText(value);
    setCopied(which);
    setTimeout(() => setCopied(''), 1600);
  }

  const firstUri = bot.oauth.redirectUris[0];
  const installLink = firstUri
    ? `${window.location.origin}/oauth2/authorize?client_id=${encodeURIComponent(bot.id)}&redirect_uri=${encodeURIComponent(firstUri)}&response_type=code&scope=${encodeURIComponent('bot commands')}`
    : '';

  return (
    <form onSubmit={save} className="mt-4 space-y-4 rounded-lg border border-tide-500/30 bg-black/20 p-4">
      <div>
        <h3 className="text-sm font-semibold">OAuth2 install</h3>
        <p className="mt-1 text-xs text-slate-400">
          Server managers can open your install link, pick a server and approve the bot. Your
          backend then swaps the one-time code for an access token.
        </p>
      </div>
      {error ? (
        <p className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-200">
          <TriangleAlert size={16} className="mt-0.5 shrink-0" />
          {error}
        </p>
      ) : null}
      <label className="block text-xs text-slate-400">
        Client ID
        <input
          readOnly
          value={bot.oauth.clientId}
          className="mt-1 block w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs text-slate-200"
        />
      </label>
      <label className="block text-xs text-slate-400">
        Redirect URIs (one per line, up to 5)
        <textarea
          value={uris}
          onChange={(event) => setUris(event.target.value)}
          rows={3}
          placeholder="https://your-bot.example/oauth/callback"
          className="mt-1 block w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs text-white outline-none focus:border-tide-500/60"
        />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={busy}
          className="rounded-[4px] bg-tide-500 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"
        >
          Save OAuth and intents
        </button>
        <button
          type="button"
          onClick={rotateSecret}
          disabled={busy}
          className="flex items-center gap-1 rounded-lg border border-white/10 px-2.5 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50"
        >
          <KeyRound size={13} /> {bot.oauth.hasSecret ? 'New client secret' : 'Make client secret'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="rounded-lg px-2.5 py-1.5 text-xs text-slate-400 hover:text-white disabled:opacity-50"
        >
          Close
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-4 text-xs text-slate-400">
        <span className="font-semibold text-slate-300">Gateway intents:</span>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={messagesIntent}
            onChange={(event) => setMessagesIntent(event.target.checked)}
            className="accent-tide-500"
          />
          Gateway messages
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={interactionsIntent}
            onChange={(event) => setInteractionsIntent(event.target.checked)}
            className="accent-tide-500"
          />
          Gateway interactions
        </label>
      </div>
      {secret ? (
        <div className="rounded-lg border border-tide-500/40 bg-tide-500/5 p-3">
          <p className="text-xs text-slate-400">This client secret is shown once. Store it like a password.</p>
          <div className="mt-2 flex gap-2">
            <code className="min-w-0 flex-1 truncate rounded bg-black/30 px-2 py-1.5 font-mono text-xs">
              {secret}
            </code>
            <button
              type="button"
              onClick={() => void copy(secret, 'secret')}
              className="flex shrink-0 items-center gap-1 rounded border border-white/10 px-2 text-xs hover:bg-white/5"
            >
              {copied === 'secret' ? <Check size={13} /> : <Copy size={13} />}
              {copied === 'secret' ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      ) : null}
      {installLink ? (
        <div className="rounded-lg border border-white/10 bg-black/20 p-3">
          <p className="text-xs text-slate-400">Install link (first redirect URI)</p>
          <div className="mt-2 flex gap-2">
            <code className="min-w-0 flex-1 truncate rounded bg-black/30 px-2 py-1.5 font-mono text-xs">
              {installLink}
            </code>
            <button
              type="button"
              onClick={() => void copy(installLink, 'link')}
              className="flex shrink-0 items-center gap-1 rounded border border-white/10 px-2 text-xs hover:bg-white/5"
            >
              {copied === 'link' ? <Check size={13} /> : <Copy size={13} />}
              {copied === 'link' ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      ) : null}
    </form>
  );
}
