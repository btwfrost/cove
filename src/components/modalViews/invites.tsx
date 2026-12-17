import { useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, Share2, Users } from 'lucide-react';
import { api } from '../../lib/api';
import { upsertGuild } from '../../lib/chat';
import { closeModal, store, toast, useApp } from '../../lib/store';
import { Button, Field, Modal, inputClass } from '../ui';
import { revealGuild } from './shared';

type InvitePreview = {
  guild: {
    id: string;
    name: string;
    iconColor: string;
    iconUrl?: string | null;
    memberCount: number;
  };
  alreadyMember: boolean;
};

export function JoinInvite({ initialCode }: { initialCode: string }) {
  const [code, setCode] = useState(initialCode);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [checking, setChecking] = useState(false);

  // Show what the code leads to before anyone joins. A short pause keeps the
  // preview from firing on every key press.
  useEffect(() => {
    const trimmed = code.trim().replace(/.*\//, '');
    setPreview(null);
    if (trimmed.length < 6) {
      setChecking(false);
      return;
    }
    let alive = true;
    setChecking(true);
    const timer = window.setTimeout(() => {
      api
        .inviteInfo(trimmed)
        .then((data) => {
          if (alive) setPreview(data as InvitePreview);
        })
        .catch(() => {
          if (alive) setPreview(null);
        })
        .finally(() => {
          if (alive) setChecking(false);
        });
    }, 350);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [code]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = code.trim().replace(/.*\//, '');
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const { guild } = await api.joinInvite(trimmed);
      upsertGuild(guild);
      revealGuild(guild);
      toast(`You joined ${guild.name}.`, 'success');
      window.history.replaceState({}, '', '/');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'That invite did not work.', 'error');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Join a server"
      subtitle="Paste an invite code, or the whole invite link."
      onClose={closeModal}
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Invite code">
          <input
            className={inputClass}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="a1b2c3d4e5f6a7b8"
            autoCapitalize="none"
            spellCheck={false}
            required
          />
        </Field>

        {preview ? (
          <div className="flex items-center gap-3 rounded-lg border border-tide-500/30 bg-tide-500/[0.06] p-3">
            {preview.guild.iconUrl ? (
              <img
                src={preview.guild.iconUrl}
                alt=""
                className="h-11 w-11 shrink-0 rounded-lg object-cover"
              />
            ) : (
              <div
                className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-base font-bold text-ink-900"
                style={{ background: preview.guild.iconColor }}
              >
                {preview.guild.name.slice(0, 1).toUpperCase()}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-white">{preview.guild.name}</p>
              <p className="flex items-center gap-1 text-xs text-slate-400">
                <Users size={12} />
                {preview.guild.memberCount} {preview.guild.memberCount === 1 ? 'member' : 'members'}
                {preview.alreadyMember ? ' · you are already in' : ''}
              </p>
            </div>
          </div>
        ) : checking ? (
          <p className="text-xs text-slate-500">Checking the invite…</p>
        ) : null}

        <p className="text-xs text-slate-500">
          No code?{' '}
          <a className="text-tide-300 hover:underline" href="/servers">
            Browse the public servers
          </a>
          .
        </p>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !code.trim()}>
            {busy ? 'Joining…' : preview?.alreadyMember ? 'Open server' : 'Join server'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function InviteModal() {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const siteOrigin = useApp((state) => state.siteOrigin);
  const [code, setCode] = useState<string | null>(guild?.inviteCode ?? null);
  const [copied, setCopied] = useState<'code' | 'link' | null>(null);

  useEffect(() => {
    if (!guild || code) return;
    void api
      .invite(guild.id)
      .then(({ code: created }) => {
        setCode(created);
        store.set((state) => ({
          guilds: state.guilds.map((entry) =>
            entry.id === guild.id ? { ...entry, inviteCode: created } : entry,
          ),
        }));
      })
      .catch(() => toast('Could not create an invite.', 'error'));
  }, [guild, code]);

  if (!guild) return null;
  const link = code ? `${siteOrigin || window.location.origin}/invite/${code}` : '';

  /** A copied or shared link is the invite the checklist waits for. */
  function markShared() {
    void api
      .markInviteShared()
      .then(() =>
        store.set((state) => ({
          user: state.user ? { ...state.user, hasInvited: true } : state.user,
        })),
      )
      .catch(() => undefined);
  }

  async function copy(value: string, which: 'code' | 'link') {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(which);
      markShared();
      window.setTimeout(() => setCopied(null), 1800);
    } catch {
      toast('Copy failed. Select the text and copy it.', 'error');
    }
  }

  return (
    <Modal
      title={`Invite people to ${guild.name}`}
      subtitle="Anyone with this code can join this server."
      onClose={closeModal}
    >
      <div className="space-y-4">
        <div className="flex items-center gap-3 rounded-lg border border-ink-700 bg-ink-900/60 p-3">
          {guild.iconUrl ? (
            <img src={guild.iconUrl} alt="" className="h-11 w-11 shrink-0 rounded-lg object-cover" />
          ) : (
            <div
              className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-base font-bold text-ink-900"
              style={{ background: guild.iconColor }}
            >
              {guild.name.slice(0, 1).toUpperCase()}
            </div>
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-white">{guild.name}</p>
            <p className="flex items-center gap-1 text-xs text-slate-400">
              <Users size={12} />
              {guild.members.length} {guild.members.length === 1 ? 'member' : 'members'}
            </p>
          </div>
        </div>

        <Field label="Invite code">
          <div className="flex gap-2">
            <input className={`${inputClass} font-mono tracking-widest`} value={code ?? '…'} readOnly />
            <Button
              type="button"
              variant="subtle"
              onClick={() => void copy(code ?? '', 'code')}
              disabled={!code}
              aria-label="Copy invite code"
              className="shrink-0"
            >
              {copied === 'code' ? <Check size={15} /> : <Copy size={15} />}
            </Button>
          </div>
        </Field>

        <Field label="Full link">
          <div className="flex gap-2">
            <input className={`${inputClass} text-xs`} value={link} readOnly />
            <Button
              type="button"
              variant="subtle"
              onClick={() => void copy(link, 'link')}
              disabled={!link}
              aria-label="Copy invite link"
              className="shrink-0"
            >
              {copied === 'link' ? <Check size={15} /> : <Copy size={15} />}
            </Button>
          </div>
        </Field>
        {link && typeof navigator !== 'undefined' && 'share' in navigator ? (
          <Button
            type="button"
            variant="ghost"
            className="w-full"
            onClick={() => {
              // The phone share sheet is the shortest path into a group chat.
              void navigator
                .share({
                  title: `Join ${guild.name} on Cove`,
                  text: `${guild.name} is on Cove. Open this link to join.`,
                  url: link,
                })
                .catch(() => undefined);
              markShared();
            }}
          >
            <Share2 size={15} /> Share link
          </Button>
        ) : null}

        <p className="rounded-lg border border-ink-700 bg-ink-900/60 px-3 py-2 text-xs leading-relaxed text-slate-500">
          This link has no expiry. Remove the server to revoke it.
        </p>

        <div className="flex justify-end">
          <Button type="button" onClick={closeModal}>
            Done
          </Button>
        </div>
      </div>
    </Modal>
  );
}
