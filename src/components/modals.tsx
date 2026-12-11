import { useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, Flag, LogOut, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { setSoundsEnabled, soundsEnabled } from '../lib/sounds';
import { ACCENTS, applyAccent, closeModal, openModal, store, toast, useApp } from '../lib/store';
import { removeGuild, upsertGuild } from '../lib/chat';
import type { Guild, PresenceStatus } from '../lib/types';
import { Avatar, Button, Field, Modal, STATUS_LABEL, StatusDot, inputClass } from './ui';
import { NewDmModal } from './direct';
import { TwoFactorPanel } from './twofactor';

const COLORS = ['#3ee0bb', '#7c9cff', '#f7a3ff', '#ffb86b', '#ff7a8a', '#9fe870', '#8cd6ff', '#c6a4ff'];

export function Modals() {
  const modal = useApp((state) => state.modal);

  switch (modal.kind) {
    case 'create-guild':
      return <CreateGuild />;
    case 'invite':
      return <InviteModal />;
    case 'guild-settings':
      return <GuildSettings />;
    case 'create-channel':
      return <CreateChannel type={modal.type} />;
    case 'channel-settings':
      return <ChannelSettings channelId={modal.channelId} />;
    case 'user-settings':
      return <UserSettings />;
    case 'join-invite':
      return <JoinInvite initialCode={modal.code ?? ''} />;
    case 'new-dm':
      return <NewDmModal />;
    case 'report':
      return <ReportModal target={modal.target} />;
    default:
      return null;
  }
}

/* ------------------------------------------------------------ create guild */

function CreateGuild() {
  const [name, setName] = useState('');
  const [color, setColor] = useState(COLORS[0]);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const { guild } = await api.createGuild({ name: name.trim(), iconColor: color });
      revealGuild(guild);
      toast(`${guild.name} is ready.`, 'success');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not create the server.', 'error');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Create a server"
      subtitle="A home for your people. You can rename it later."
      onClose={closeModal}
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Server name">
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Night Shift"
            maxLength={32}
            required
            minLength={2}
          />
        </Field>

        <Field label="Icon color">
          <div className="flex flex-wrap gap-2">
            {COLORS.map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setColor(value)}
                className={`h-8 w-8 rounded-xl transition ${
                  color === value ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-800' : ''
                }`}
                style={{ background: value }}
                aria-label={`Color ${value}`}
              />
            ))}
          </div>
        </Field>

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || name.trim().length < 2}>
            {busy ? 'Creating…' : 'Create server'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function revealGuild(guild: Guild) {
  upsertGuild(guild);
  store.set({ view: 'guild', activeGuildId: guild.id, activeDmId: null, mobile: 'chat' });
  const text = guild.channels.find((channel) => channel.type === 'text');
  if (text) {
    store.set({ activeChannelId: text.id });
    void import('../lib/chat').then((mod) => mod.loadMessages(text.id));
  }
}

/* --------------------------------------------------------------- join invite */

function JoinInvite({ initialCode }: { initialCode: string }) {
  const [code, setCode] = useState(initialCode);
  const [busy, setBusy] = useState(false);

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
            placeholder="a1b2c3d4"
            autoCapitalize="none"
            spellCheck={false}
            required
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !code.trim()}>
            {busy ? 'Joining…' : 'Join server'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/* ------------------------------------------------------------------ invite */

function InviteModal() {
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

  async function copy(value: string, which: 'code' | 'link') {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(which);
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
        <Field label="Invite code">
          <div className="flex gap-2">
            <input className={`${inputClass} font-mono tracking-widest`} value={code ?? '…'} readOnly />
            <Button
              type="button"
              variant="subtle"
              onClick={() => void copy(code ?? '', 'code')}
              disabled={!code}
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
              className="shrink-0"
            >
              {copied === 'link' ? <Check size={15} /> : <Copy size={15} />}
            </Button>
          </div>
        </Field>

        <p className="rounded-xl border border-ink-700 bg-ink-900/60 px-3 py-2 text-xs leading-relaxed text-slate-500">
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

/* ----------------------------------------------------------- guild settings */

function GuildSettings() {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const [name, setName] = useState(guild?.name ?? '');
  const [color, setColor] = useState(guild?.iconColor ?? COLORS[0]);
  const [busy, setBusy] = useState(false);

  if (!guild) return null;
  const isOwner = guild.role === 'owner';
  const canEdit = isOwner || guild.role === 'admin';

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    try {
      const { guild: updated } = await api.updateGuild(guild!.id, {
        name: name.trim(),
        iconColor: color,
      });
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === updated.id ? { ...updated, role: entry.role } : entry,
        ),
      }));
      toast('Server updated.', 'success');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
      setBusy(false);
    }
  }

  async function leave() {
    if (!window.confirm(`Leave ${guild!.name}? You can rejoin with an invite.`)) return;
    try {
      await api.leaveGuild(guild!.id);
      removeGuild(guild!.id);
      toast('You left the server.', 'info');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not leave.', 'error');
    }
  }

  async function destroy() {
    if (
      !window.confirm(
        `Delete ${guild!.name} for everyone? All channels and messages are removed. This cannot be undone.`,
      )
    ) {
      return;
    }
    try {
      await api.deleteGuild(guild!.id);
      removeGuild(guild!.id);
      toast('Server deleted.', 'info');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete.', 'error');
    }
  }

  return (
    <Modal
      title="Server settings"
      subtitle={guild.role === 'owner' ? 'You own this server.' : 'Admins can edit names and colors.'}
      onClose={closeModal}
    >
      <form onSubmit={save} className="space-y-4">
        <div className="flex items-center gap-3 rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
          <Avatar name={name || guild.name} color={color} size={44} rounded="squircle" />
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-slate-100">{name || guild.name}</p>
            <p className="text-xs text-slate-500">{guild.members.length} members</p>
          </div>
        </div>

        <Field label="Server name">
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={32}
            required
            disabled={!canEdit}
          />
        </Field>

        <Field label="Icon color">
          <div className="flex flex-wrap gap-2">
            {COLORS.map((value) => (
              <button
                key={value}
                type="button"
                disabled={!canEdit}
                onClick={() => setColor(value)}
                className={`h-8 w-8 rounded-xl transition disabled:opacity-40 ${
                  color === value ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-800' : ''
                }`}
                style={{ background: value }}
              />
            ))}
          </div>
        </Field>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={() => void leave()}>
            <LogOut size={15} /> Leave
          </Button>
          <div className="flex gap-2">
            <Button type="button" variant="ghost" onClick={() => openModal({ kind: 'invite' })}>
              Invite
            </Button>
            <Button type="submit" disabled={busy || !canEdit}>
              {busy ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>

        {isOwner ? (
          <button
            type="button"
            onClick={() => void destroy()}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/20"
          >
            <Trash2 size={14} /> Delete this server
          </button>
        ) : null}
      </form>
    </Modal>
  );
}

/* --------------------------------------------------------- create channel */

function CreateChannel({ type }: { type: 'text' | 'voice' }) {
  const guildId = useApp((state) => state.activeGuildId);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!guildId || busy || !name.trim()) return;
    setBusy(true);
    try {
      const { channel } = await api.createChannel(guildId, { name: name.trim(), type });
      store.set((state) => ({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId ? { ...guild, channels: [...guild.channels, channel] } : guild,
        ),
      }));
      if (type === 'text') {
        store.set({ activeChannelId: channel.id, mobile: 'chat' });
        void import('../lib/chat').then((mod) => mod.loadMessages(channel.id));
      }
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not create the channel.', 'error');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={type === 'text' ? 'New text channel' : 'New voice room'}
      subtitle={
        type === 'text'
          ? 'Lowercase words and dashes work best.'
          : 'Up to 8 people can talk in one room.'
      }
      onClose={closeModal}
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Channel name">
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={type === 'text' ? 'patch-notes' : 'Late Night'}
            maxLength={32}
            required
            autoFocus
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy ? 'Creating…' : 'Create channel'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/* -------------------------------------------------------- channel settings */

function ChannelSettings({ channelId }: { channelId: string }) {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const channel = guild?.channels.find((entry) => entry.id === channelId) ?? null;
  const [name, setName] = useState(channel?.name ?? '');
  const [topic, setTopic] = useState(channel?.topic ?? '');
  const [busy, setBusy] = useState(false);

  if (!guild || !channel) return null;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const { channel: updated } = await api.updateChannel(channel!.id, {
        name: name.trim() || channel!.name,
        topic,
      });
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === guild!.id
            ? {
                ...entry,
                channels: entry.channels.map((item) =>
                  item.id === updated.id ? updated : item,
                ),
              }
            : entry,
        ),
      }));
      toast('Channel updated.', 'success');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
      setBusy(false);
    }
  }

  async function remove() {
    if (!window.confirm(`Delete #${channel!.name}? Its messages go too.`)) return;
    try {
      await api.deleteChannel(channel!.id);
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === guild!.id
            ? { ...entry, channels: entry.channels.filter((item) => item.id !== channel!.id) }
            : entry,
        ),
      }));
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not delete.', 'error');
    }
  }

  return (
    <Modal title="Channel settings" subtitle={`#${channel.name}`} onClose={closeModal}>
      <form onSubmit={save} className="space-y-4">
        <Field label="Name">
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={32}
            required
          />
        </Field>
        {channel.type === 'text' ? (
          <Field label="Topic" hint="optional">
            <input
              className={inputClass}
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
              placeholder="What is this channel for?"
              maxLength={200}
            />
          </Field>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" onClick={() => void remove()}>
            <Trash2 size={15} /> Delete
          </Button>
          <div className="flex gap-2">
            <Button type="button" variant="ghost" onClick={closeModal}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

/* ----------------------------------------------------------- user settings */

function UserSettings() {
  const user = useApp((state) => state.user);
  const [displayName, setDisplayName] = useState(user?.displayName ?? '');
  const [status, setStatus] = useState<PresenceStatus>(user?.status ?? 'online');
  const [accent, setAccent] = useState(user?.accent ?? ACCENTS[0]);
  const [bio, setBio] = useState(user?.bio ?? '');
  const [busy, setBusy] = useState(false);

  if (!user) return null;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const { user: updated } = await api.updateMe({
        displayName: displayName.trim(),
        status,
        accent,
        bio: bio.trim(),
      });
      store.set((state) => ({
        user: updated,
        guilds: state.guilds.map((guild) => ({
          ...guild,
          members: guild.members.map((member) =>
            member.id === updated.id ? { ...member, ...updated } : member,
          ),
        })),
        presence: { ...state.presence, [updated.id]: status },
      }));
      applyAccent(updated.accent ?? accent);
      const { send } = await import('../lib/socket');
      send({ type: 'status', status });
      toast('Saved.', 'success');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
      setBusy(false);
    }
  }

  return (
    <Modal title="Account" subtitle={`@${user.username}`} onClose={closeModal}>
      <form onSubmit={save} className="space-y-4">
        <div className="flex items-center gap-3 rounded-2xl border border-ink-700 bg-ink-900/50 p-3">
          <Avatar name={displayName || user.displayName} color={user.avatarColor} size={46} status={status} />
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-slate-100">
              {displayName || user.displayName}
            </p>
            <p className="truncate text-xs text-slate-500">@{user.username}</p>
          </div>
        </div>

        <Field label="Display name">
          <input
            className={inputClass}
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            maxLength={32}
            required
          />
        </Field>

        <Field label="Status">
          <div className="grid grid-cols-2 gap-2">
            {(['online', 'idle', 'dnd', 'invisible'] as PresenceStatus[]).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setStatus(value)}
                className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-sm transition ${
                  status === value
                    ? 'border-tide-500/60 bg-tide-500/10 text-tide-100'
                    : 'border-ink-600 text-slate-300 hover:border-ink-500'
                }`}
              >
                <StatusDot status={value} ring={false} />
                {STATUS_LABEL[value]}
              </button>
            ))}
          </div>
        </Field>

        <Field label="Accent colour" hint="buttons and highlights">
          <div className="flex flex-wrap gap-2">
            {ACCENTS.map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => {
                  setAccent(value);
                  applyAccent(value);
                }}
                className={`h-8 w-8 rounded-xl transition ${
                  accent === value ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-800' : ''
                }`}
                style={{ background: value }}
                aria-label={`Accent ${value}`}
              />
            ))}
          </div>
        </Field>

        <Field label="Bio" hint={`${bio.length} / 190`}>
          <textarea
            className={`${inputClass} min-h-[70px] resize-none`}
            value={bio}
            onChange={(event) => setBio(event.target.value.slice(0, 190))}
            placeholder="A line about you. Friends see it on your profile."
            maxLength={190}
            rows={3}
          />
        </Field>

        <div className="flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => void api.logout().finally(() => window.location.reload())}
          >
            <LogOut size={15} /> Sign out
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>

      {/* Outside the form: the panel has its own fields and buttons. */}
      <div className="mt-4">
        <TwoFactorPanel />
      </div>

      <button
        type="button"
        onClick={() => {
          const next = !soundsEnabled();
          setSoundsEnabled(next);
          toast(next ? 'Sounds on.' : 'Sounds off.', 'info');
        }}
        className="mt-3 flex w-full items-center justify-between rounded-2xl border border-ink-700 bg-ink-900/50 px-3 py-2.5 text-left transition hover:border-ink-500"
      >
        <span>
          <span className="block text-sm font-medium text-slate-200">Call sounds</span>
          <span className="mt-0.5 block text-xs text-slate-500">
            Join and leave tones in voice, plus new message ticks.
          </span>
        </span>
        <span
          className={`relative h-6 w-10 shrink-0 rounded-full transition ${
            soundsEnabled() ? 'bg-tide-400' : 'bg-ink-600'
          }`}
        >
          <span
            className={`absolute top-0.5 h-5 w-5 rounded-full bg-ink-900 transition-all ${
              soundsEnabled() ? 'left-[18px]' : 'left-0.5'
            }`}
          />
        </span>
      </button>

      <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 border-t border-ink-700 pt-3 text-[11px] text-slate-500">
        <a href="/rules" className="transition hover:text-slate-200">Community rules</a>
        <a href="/terms" className="transition hover:text-slate-200">Terms</a>
        <a href="/privacy" className="transition hover:text-slate-200">Privacy</a>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ report */

const REASONS = [
  ['spam', 'Spam or advertising'],
  ['harassment', 'Harassment or bullying'],
  ['hate', 'Hate speech'],
  ['sexual', 'Sexual content'],
  ['violence', 'Violence or threats'],
  ['scam', 'Scam or phishing'],
  ['other', 'Something else'],
] as const;

function ReportModal({
  target,
}: {
  target: { userId?: string; messageId?: string; dmMessageId?: string; label: string };
}) {
  const [reason, setReason] = useState<(typeof REASONS)[number][0]>('spam');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await api.report({
        userId: target.userId,
        messageId: target.messageId,
        dmMessageId: target.dmMessageId,
        reason,
        note: note.trim() || undefined,
      });
      toast('Report sent. The operator will see it.', 'success');
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not send the report.', 'error');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Report"
      subtitle={`Tell the operator what is wrong with ${target.label}. This is private.`}
      onClose={closeModal}
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Reason">
          <div className="grid gap-1.5">
            {REASONS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setReason(value)}
                className={`rounded-xl border px-3 py-2 text-left text-sm transition ${
                  reason === value
                    ? 'border-tide-500/60 bg-tide-500/10 text-tide-100'
                    : 'border-ink-600 text-slate-300 hover:border-ink-500'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>

        <Field label="Anything else" hint={`${note.length} / 500`}>
          <textarea
            className={`${inputClass} min-h-[70px] resize-none`}
            value={note}
            onChange={(event) => setNote(event.target.value.slice(0, 500))}
            maxLength={500}
            rows={3}
            placeholder="Optional. Times, names, what happened."
          />
        </Field>

        <p className="text-[11px] leading-relaxed text-slate-500">
          Five reports an hour is the limit. Abuse of this button breaks the rules.
        </p>

        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            <Flag size={15} /> {busy ? 'Sending…' : 'Send report'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
