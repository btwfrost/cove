import { useEffect, useState, type FormEvent } from 'react';
import { Check, Copy } from 'lucide-react';
import { api } from '../../lib/api';
import { store, toast } from '../../lib/store';
import type { EmailInvite, Guild } from '../../lib/types';
import { Button, inputClass } from '../ui';

/** Live invite codes with their join counts. */
export function Invites({ guild }: { guild: Guild }) {
  const [invites, setInvites] = useState<
    { code: string; uses: number; createdAt: number; maxUses: number | null; expiresAt: number | null }[] | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [maxUses, setMaxUses] = useState('10');
  const [expiresHours, setExpiresHours] = useState('24');
  const [emails, setEmails] = useState<EmailInvite[] | null>(null);
  const [address, setAddress] = useState('');
  const [sending, setSending] = useState(false);
  const canManage = guild.role === 'owner' || guild.role === 'admin';

  useEffect(() => {
    let alive = true;
    api
      .guildSettings(guild.id)
      .then((data) => {
        if (alive) setInvites(data.invites);
      })
      .catch(() => {
        if (alive) setInvites([]);
      });
    return () => {
      alive = false;
    };
  }, [guild.id]);

  useEffect(() => {
    if (!canManage) return;
    let alive = true;
    api
      .emailInvites(guild.id)
      .then(({ invites: list }) => {
        if (alive) setEmails(list);
      })
      .catch(() => {
        if (alive) setEmails([]);
      });
    return () => {
      alive = false;
    };
  }, [guild.id, canManage]);

  async function rotate() {
    if (!window.confirm('Make a new code? The old one stops working at once.')) return;
    setBusy(true);
    try {
      const { code } = await api.rotateInvite(guild.id);
      setInvites([{ code, uses: 0, createdAt: Date.now(), maxUses: null, expiresAt: null }]);
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === guild.id ? { ...entry, inviteCode: code } : entry,
        ),
      }));
      toast('New invite code made. The old one is dead.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not make a code.', 'error');
    }
    setBusy(false);
  }

  async function makeLimited() {
    const uses = Number(maxUses);
    const hours = Number(expiresHours);
    if (!Number.isInteger(uses) || uses < 0 || uses > 1000) {
      toast('Use a limit from 0 to 1000.', 'error');
      return;
    }
    if (!Number.isFinite(hours) || hours < 0 || hours > 720) {
      toast('Use an end time from 0 to 720 hours.', 'error');
      return;
    }
    setBusy(true);
    try {
      const { invite } = await api.createInvite(guild.id, {
        maxUses: uses,
        expiresInHours: hours,
      });
      setInvites((list) => [invite, ...(list ?? [])]);
      toast('Limited invite made.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not make a code.', 'error');
    }
    setBusy(false);
  }

  async function revoke(code: string) {
    if (!window.confirm('Revoke this code? Anyone with the link cannot join with it.')) return;
    setBusy(true);
    try {
      await api.revokeInvite(guild.id, code);
      setInvites((list) => (list ?? []).filter((entry) => entry.code !== code));
      toast('Invite revoked.', 'info');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not revoke it.', 'error');
    }
    setBusy(false);
  }

  async function sendByEmail(event: FormEvent) {
    event.preventDefault();
    const email = address.trim();
    if (sending || !email) return;
    setSending(true);
    try {
      const { invite } = await api.createEmailInvite(guild.id, email);
      setEmails((list) => [invite, ...(list ?? [])]);
      setAddress('');
      toast(`Invitation sent to ${invite.email}.`, 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not send it.', 'error');
    }
    setSending(false);
  }

  async function cancelEmail(id: string) {
    if (!window.confirm('Cancel this invitation? The link stops working.')) return;
    setSending(true);
    try {
      await api.cancelEmailInvite(guild.id, id);
      setEmails((list) => (list ?? []).filter((entry) => entry.id !== id));
      toast('Invitation cancelled.', 'info');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not cancel it.', 'error');
    }
    setSending(false);
  }

  async function copy(code: string) {
    const link = `${window.location.origin}/invite/${code}`;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(code);
      window.setTimeout(() => setCopied(null), 1600);
    } catch {
      toast(link, 'info');
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm leading-relaxed text-slate-400">
        Anyone with a link can join this server. A code can have a use limit or an end time.
        Revoke one when it has gone too far.
      </p>

      {canManage ? (
        <div className="rounded-xl border border-ink-700 bg-ink-900/50 p-3">
          <p className="text-sm font-medium text-slate-200">Limited invite</p>
          <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
            <label className="text-xs text-slate-400">
              Uses
              <input
                type="number"
                min={0}
                max={1000}
                className={`${inputClass} mt-1`}
                value={maxUses}
                onChange={(event) => setMaxUses(event.target.value)}
                disabled={busy}
              />
            </label>
            <label className="text-xs text-slate-400">
              Ends after hours
              <input
                type="number"
                min={0}
                max={720}
                className={`${inputClass} mt-1`}
                value={expiresHours}
                onChange={(event) => setExpiresHours(event.target.value)}
                disabled={busy}
              />
            </label>
            <Button type="button" disabled={busy} onClick={() => void makeLimited()}>
              Make
            </Button>
          </div>
          <p className="mt-1 text-[11px] text-slate-500">0 means no limit for that field.</p>
        </div>
      ) : null}

      {invites === null ? (
        <p className="text-sm text-slate-500">Loading invites…</p>
      ) : invites.length === 0 ? (
        <div className="rounded-xl border border-ink-700 bg-ink-900/50 p-4 text-sm text-slate-400">
          There is no live invite code.
          {canManage ? (
            <Button type="button" className="mt-3 w-full" disabled={busy} onClick={() => void rotate()}>
              Make an invite code
            </Button>
          ) : null}
        </div>
      ) : (
        <ul className="space-y-2">
          {invites.map((entry) => (
            <li key={entry.code} className="rounded-xl border border-ink-700 bg-ink-900/50 p-3">
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate text-sm text-slate-200">{entry.code}</code>
                <span className="shrink-0 text-[11px] text-slate-500">
                  {entry.uses} {entry.uses === 1 ? 'join' : 'joins'}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                Made {new Date(entry.createdAt).toLocaleDateString()}
                {entry.maxUses ? ` · ${entry.uses} of ${entry.maxUses} uses` : ' · no use limit'}
                {entry.expiresAt
                  ? ` · ends ${new Date(entry.expiresAt).toLocaleString()}`
                  : ' · no end time'}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void copy(entry.code)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-slate-300 transition hover:text-white"
                >
                  {copied === entry.code ? <Check size={13} /> : <Copy size={13} />}
                  {copied === entry.code ? 'Copied' : 'Copy link'}
                </button>
                {canManage ? (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void rotate()}
                      className="rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-slate-300 transition hover:text-white disabled:opacity-50"
                    >
                      Make new code
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void revoke(entry.code)}
                      className="rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs text-rose-300 transition hover:border-rose-500/40 disabled:opacity-50"
                    >
                      Revoke
                    </button>
                  </>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      {canManage ? (
        <div className="rounded-xl border border-ink-700 bg-ink-900/50 p-3">
          <p className="text-sm font-medium text-slate-200">Invite by email</p>
          <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
            The invitee gets a link. It works once, then it stops. Email needs the mail
            service on this server.
          </p>
          <form className="mt-2 flex gap-2" onSubmit={(event) => void sendByEmail(event)}>
            <input
              type="email"
              className={inputClass}
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              maxLength={254}
              placeholder="name@example.com"
              aria-label="Email address to invite"
              disabled={sending}
            />
            <Button type="submit" disabled={sending || !address.trim()}>
              {sending ? 'Sending…' : 'Send'}
            </Button>
          </form>
          {emails === null ? (
            <p className="mt-2 text-xs text-slate-500">Loading invitations…</p>
          ) : emails.length === 0 ? (
            <p className="mt-2 text-xs text-slate-500">No email invitation yet.</p>
          ) : (
            <ul className="mt-2 space-y-1.5">
              {emails.map((entry) => (
                <li
                  key={entry.id}
                  className="flex items-center gap-2 rounded-lg border border-ink-700/70 px-2.5 py-1.5"
                >
                  <span className="min-w-0 flex-1 truncate text-xs text-slate-300">
                    {entry.email}
                  </span>
                  <span className="shrink-0 text-[11px] text-slate-500">
                    {entry.acceptedAt ? 'Joined' : 'Pending'}
                  </span>
                  <span className="shrink-0 text-[11px] text-slate-600">
                    {new Date(entry.createdAt).toLocaleDateString()}
                  </span>
                  {entry.acceptedAt ? null : (
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => void cancelEmail(entry.id)}
                      className="shrink-0 rounded-lg border border-ink-600 px-2 py-1 text-[11px] text-rose-300 transition hover:border-rose-500/40 disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      <p className="text-[11px] leading-relaxed text-slate-500">
        A member can still make a code from the invite dialog. Revoking here stops the old one.
      </p>
    </div>
  );
}
