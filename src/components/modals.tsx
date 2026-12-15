import { Suspense, lazy, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Check, Copy, Flag, Loader2, Minus, Share2, ShieldCheck, Trash2, Users, X } from 'lucide-react';
import { api } from '../lib/api';
import { closeModal, store, toast, useApp } from '../lib/store';
import { upsertGuild } from '../lib/chat';
import type { ChannelPermissionName, Guild } from '../lib/types';
import { Button, Field, Modal, inputClass } from './ui';
import { NewDmModal } from './direct';
import { GuildSettings } from './guildSettings';
import { UserProfileModal } from './userProfile';
import { ReactionRoleModal } from './reactionRole';
import { HangoutsModal } from './hangouts';
import { InboxModal, NotificationModal } from './notifications';

const COLORS = ['#5865f2', '#7c9cff', '#f7a3ff', '#ffb86b', '#ff7a8a', '#9fe870', '#8cd6ff', '#c6a4ff'];

// Group dialogs load on demand, so their controls stay out of the first load.
const GroupDmModal = lazy(() =>
  import('./dm/groupDmModal').then((module) => ({ default: module.GroupDmModal })),
);
const GroupSafetyModal = lazy(() =>
  import('./dm/groupSafetyModal').then((module) => ({ default: module.GroupSafetyModal })),
);
const ScheduleModal = lazy(() =>
  import('./scheduleModal').then((module) => ({ default: module.ScheduleModal })),
);
const UserSettings = lazy(() =>
  import('./userSettings').then((module) => ({ default: module.UserSettings })),
);

export function Modals() {
  const modal = useApp((state) => state.modal);

  switch (modal.kind) {
    case 'create-guild':
      return <CreateGuild />;
    case 'invite':
      return <InviteModal />;
    case 'guild-settings':
      return <GuildSettings initialTab={modal.tab} />;
    case 'create-channel':
      return <CreateChannel type={modal.type} />;
    case 'category-name':
      return (
        <CategoryName
          guildId={modal.guildId}
          categoryId={modal.categoryId}
          initial={modal.initial ?? ''}
        />
      );
    case 'category-delete':
      return (
        <CategoryDelete guildId={modal.guildId} categoryId={modal.categoryId} name={modal.name} />
      );
    case 'channel-in-category':
      return (
        <ChannelInCategory
          guildId={modal.guildId}
          categoryId={modal.categoryId}
          type={modal.type}
        />
      );
    case 'channel-settings':
      return <ChannelSettings channelId={modal.channelId} />;
    case 'channel-permissions':
      return <ChannelPermissions channelId={modal.channelId} />;
    case 'reaction-role':
      return <ReactionRoleModal messageId={modal.messageId} channelId={modal.channelId} />;
    case 'user-settings':
      return (
        <Suspense fallback={null}>
          <UserSettings initialTab={modal.tab} />
        </Suspense>
      );
    case 'custom-status':
      return <CustomStatusModal />;
    case 'user-profile':
      return (
        <UserProfileModal
          userId={modal.userId}
          guildId={modal.guildId}
          snapshot={modal.snapshot}
        />
      );
    case 'join-invite':
      return <JoinInvite initialCode={modal.code ?? ''} />;
    case 'new-dm':
      return <NewDmModal />;
    case 'group-dm':
      return (
        <Suspense fallback={null}>
          <GroupDmModal dmId={modal.dmId} />
        </Suspense>
      );
    case 'group-safety':
      return (
        <Suspense fallback={null}>
          <GroupSafetyModal dmId={modal.dmId} />
        </Suspense>
      );
    case 'schedule':
      return (
        <Suspense fallback={null}>
          <ScheduleModal scope={modal.scope} targetId={modal.targetId} initial={modal.initial} />
        </Suspense>
      );
    case 'hangouts':
      return <HangoutsModal />;
    case 'notifications':
      return (
        <NotificationModal
          guildId={modal.guildId}
          channelId={modal.channelId}
          label={modal.label}
        />
      );
    case 'inbox':
      return <InboxModal />;
    case 'report':
      return <ReportModal target={modal.target} />;
    default:
      return null;
  }
}

/* ------------------------------------------------------------ create guild */

type DiscordPreview = Awaited<ReturnType<typeof api.discordPreview>>['preview'];

function CreateGuild() {
  const [mode, setMode] = useState<'new' | 'discord'>('new');
  const [name, setName] = useState('');
  const [color, setColor] = useState(COLORS[0]);
  const [busy, setBusy] = useState(false);
  const [guildId, setGuildId] = useState('');
  const [token, setToken] = useState('');
  const [preview, setPreview] = useState<DiscordPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [importError, setImportError] = useState('');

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

  async function readDiscord() {
    if (previewBusy) return;
    setPreviewBusy(true);
    setImportError('');
    setPreview(null);
    try {
      const result = await api.discordPreview({ guildId: guildId.trim(), token: token.trim() });
      setPreview(result.preview);
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Could not read that server.');
    }
    setPreviewBusy(false);
  }

  async function importDiscord() {
    if (!preview || busy) return;
    setBusy(true);
    setImportError('');
    try {
      const { guild, warnings } = await api.discordImport({
        guildId: guildId.trim(),
        token: token.trim(),
      });
      setToken('');
      revealGuild(guild);
      toast(
        warnings.length
          ? `${guild.name} is ready. Read the import notes in the server settings.`
          : `${guild.name} is ready.`,
        'success',
      );
      closeModal();
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Could not finish the import.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Create a server"
      subtitle="A home for your people. You can rename it later."
      onClose={closeModal}
    >
      <div className="mb-4 grid grid-cols-2 rounded-[4px] bg-ink-900 p-1 text-sm">
        <button
          type="button"
          onClick={() => setMode('new')}
          className={`rounded-[3px] px-3 py-1.5 font-medium transition ${
            mode === 'new' ? 'bg-ink-650 text-white' : 'text-ink-400 hover:text-[#dbdee1]'
          }`}
        >
          New server
        </button>
        <button
          type="button"
          onClick={() => setMode('discord')}
          className={`rounded-[3px] px-3 py-1.5 font-medium transition ${
            mode === 'discord' ? 'bg-ink-650 text-white' : 'text-ink-400 hover:text-[#dbdee1]'
          }`}
        >
          Import from Discord
        </button>
      </div>

      {mode === 'new' ? (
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
                  className={`h-8 w-8 rounded-full transition ${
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
      ) : (
        <div className="space-y-4">
          <div className="rounded-lg border border-ink-700 bg-ink-900/60 p-3 text-xs leading-relaxed text-slate-400">
            Add your own Discord bot to the server, then paste its token here. Cove reads
            the server once. The token is not saved. The icon, channels, categories and roles
            are copied; members and old messages are not.
          </div>
          <Field label="Discord server ID">
            <input
              className={inputClass}
              value={guildId}
              onChange={(event) => {
                setGuildId(event.target.value.replace(/[^0-9]/g, '').slice(0, 20));
                setPreview(null);
              }}
              inputMode="numeric"
              placeholder="123456789012345678"
              maxLength={20}
            />
          </Field>
          <Field label="Bot token" hint="Needed for this import only. It is not stored.">
            <input
              className={inputClass}
              type="password"
              value={token}
              onChange={(event) => {
                setToken(event.target.value);
                setPreview(null);
              }}
              autoComplete="off"
              placeholder="Discord bot token"
              maxLength={200}
            />
          </Field>
          {importError ? <p className="text-xs text-rose-300">{importError}</p> : null}
          {preview ? (
            <div className="rounded-lg border border-tide-500/30 bg-tide-500/5 p-3">
              <p className="text-sm font-semibold text-white">{preview.name}</p>
              <p className="mt-1 text-xs text-slate-400">
                {preview.counts.categories} categories · {preview.counts.channels} channels ·{' '}
                {preview.counts.roles} roles · {preview.counts.emojis} emoji
              </p>
              <p className="mt-2 text-xs leading-relaxed text-slate-500">
                The server is made only when you press Import. Nothing has changed in Discord.
              </p>
              {preview.warnings.length ? (
                <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto text-[11px] leading-relaxed text-amber-200">
                  {preview.warnings.map((warning) => (
                    <li key={warning}>• {warning}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={closeModal}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={previewBusy || busy || !guildId || !token}
              onClick={() => void readDiscord()}
            >
              {previewBusy ? <Loader2 size={14} className="animate-spin" /> : null}
              {preview ? 'Read again' : 'Preview'}
            </Button>
            <Button
              type="button"
              disabled={!preview || busy}
              onClick={() => void importDiscord()}
            >
              {busy ? 'Importing…' : 'Import server'}
            </Button>
          </div>
        </div>
      )}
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

function JoinInvite({ initialCode }: { initialCode: string }) {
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

/* --------------------------------------------------------- create channel */

/* -------------------------------------------------------- categories */

/** One small dialog for a new folder name, or a new name for an old one. */
function CategoryName({
  guildId,
  categoryId,
  initial,
}: {
  guildId: string;
  categoryId?: string;
  initial: string;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clean = name.trim();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || clean.length < 1) return;
    setBusy(true);
    setError(null);
    try {
      if (categoryId) {
        const { category } = await api.updateCategory(categoryId, { name: clean });
        store.set((state) => ({
          guilds: state.guilds.map((guild) =>
            guild.id === guildId
              ? {
                  ...guild,
                  categories: (guild.categories ?? []).map((one) =>
                    one.id === categoryId ? category : one,
                  ),
                }
              : guild,
          ),
        }));
        toast('Category renamed.', 'success');
      } else {
        const { category } = await api.createCategory(guildId, { name: clean });
        store.set((state) => ({
          guilds: state.guilds.map((guild) =>
            guild.id === guildId
              ? { ...guild, categories: [...(guild.categories ?? []), category] }
              : guild,
          ),
        }));
        toast('Category added.', 'success');
      }
      closeModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That name was not saved.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={categoryId ? 'Rename category' : 'New category'}
      subtitle="A folder keeps the channel list short. Drag channels into it later."
      onClose={closeModal}
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Category name">
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Projects"
            maxLength={40}
            required
            autoFocus
          />
        </Field>
        <div className="flex min-h-[1.25rem] items-center justify-between gap-3 text-xs">
          <span className="text-slate-500">{clean.length} / 40</span>
          {error ? <span className="text-rose-300">{error}</span> : null}
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || clean.length < 1}>
            {busy ? 'Saving…' : categoryId ? 'Save name' : 'Create category'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Deleting a folder keeps its channels; they move back to the top. */
function CategoryDelete({
  guildId,
  categoryId,
  name,
}: {
  guildId: string;
  categoryId: string;
  name: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteCategory(categoryId);
      store.set((state) => ({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId
            ? {
                ...guild,
                categories: (guild.categories ?? []).filter((one) => one.id !== categoryId),
                channels: guild.channels.map((channel) =>
                  channel.categoryId === categoryId ? { ...channel, categoryId: null } : channel,
                ),
              }
            : guild,
        ),
      }));
      toast('Category deleted.', 'success');
      closeModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the category.');
      setBusy(false);
    }
  }

  return (
    <Modal title="Delete category" subtitle="The channels inside stay; they move to the top." onClose={closeModal}>
      <div className="space-y-4">
        <p className="text-sm text-slate-300">
          Delete <span className="font-semibold text-white">{name}</span>?
        </p>
        {error ? <p className="text-xs text-rose-300">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="button" variant="danger" onClick={() => void remove()} disabled={busy}>
            {busy ? 'Deleting…' : 'Delete category'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** A channel made straight inside a folder, in one small dialog. */
function ChannelInCategory({
  guildId,
  categoryId,
  type,
}: {
  guildId: string;
  categoryId: string;
  type: 'text' | 'voice';
}) {
  const categoryName = useApp(
    (state) =>
      state.guilds
        .find((guild) => guild.id === guildId)
        ?.categories?.find((one) => one.id === categoryId)?.name ?? 'this category',
  );
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { channel } = await api.createChannel(guildId, { name: name.trim(), type });
      // The channel is made first, then moved into the folder in one more call.
      await api.updateChannel(channel.id, { categoryId }).catch(() => undefined);
      store.set((state) => ({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId
            ? { ...guild, channels: [...guild.channels, { ...channel, categoryId }] }
            : guild,
        ),
      }));
      if (type === 'text') {
        store.set({ activeChannelId: channel.id, mobile: 'chat' });
        void import('../lib/chat').then((mod) => mod.loadMessages(channel.id));
      }
      toast('Channel added.', 'success');
      closeModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the channel.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={type === 'text' ? 'New text channel' : 'New voice room'}
      subtitle={`It goes inside ${categoryName}.`}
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
        {error ? <p className="text-xs text-rose-300">{error}</p> : null}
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
  const [slow, setSlow] = useState<number>(0);

  useEffect(() => {
    let alive = true;
    fetch(`/api/channels/${channelId}/slowmode`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (alive && data) setSlow(Number(data.slowmodeSeconds ?? 0));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [channelId]);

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
      if (channel!.type === 'text') {
        const res = await fetch(`/api/channels/${channel!.id}/slowmode`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ seconds: slow }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(data?.error ?? 'Slow mode was not saved.');
        }
      }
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
          <Field label="Slow mode" hint="one message per person">
            <select
              className={inputClass}
              value={slow}
              onChange={(event) => setSlow(Number(event.target.value))}
            >
              <option value={0}>Off</option>
              <option value={5}>5 seconds</option>
              <option value={10}>10 seconds</option>
              <option value={30}>30 seconds</option>
              <option value={60}>1 minute</option>
            </select>
          </Field>
        ) : null}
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
  target: {
    userId?: string;
    messageId?: string;
    dmMessageId?: string;
    dmId?: string;
    label: string;
  };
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
        dmId: target.dmId,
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
                className={`rounded-lg border px-3 py-2 text-left text-sm transition ${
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

/* ------------------------------------------------------ channel permissions */

const CHANNEL_PERMISSIONS: { key: ChannelPermissionName; label: string }[] = [
  { key: 'viewChannel', label: 'View channel' },
  { key: 'sendMessages', label: 'Send messages' },
  { key: 'addReactions', label: 'Add reactions' },
];

type ChannelChoice = 'allow' | 'neutral' | 'deny';

function ChannelPermissions({ channelId }: { channelId: string }) {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const channel = guild?.channels.find((entry) => entry.id === channelId) ?? null;
  const [rows, setRows] = useState<Record<string, { allow: string[]; deny: string[] }>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    api
      .channelPermissions(channelId)
      .then(({ overrides }) => {
        if (!alive) return;
        const next: Record<string, { allow: string[]; deny: string[] }> = {};
        for (const row of overrides) next[row.roleId] = { allow: row.allow, deny: row.deny };
        setRows(next);
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : 'Could not read the permissions.');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [channelId]);

  if (!guild || !channel) return null;

  // The three base roles have fixed ids; made roles come from the server.
  const BASE_IDS = new Set(['owner', 'admin', 'member']);
  const roles = [
    { id: 'member', name: '@everyone', color: '#9aa4b2' },
    { id: 'admin', name: 'Admin', color: '#7c9cff' },
    ...(guild.roles ?? [])
      .filter((role) => !BASE_IDS.has(role.id))
      .map((role) => ({ id: role.id, name: role.name, color: role.color })),
  ];

  function choiceFor(roleId: string, key: string): ChannelChoice {
    const row = rows[roleId];
    if (row?.allow.includes(key)) return 'allow';
    if (row?.deny.includes(key)) return 'deny';
    return 'neutral';
  }

  async function pick(roleId: string, key: string, choice: ChannelChoice) {
    const before = rows[roleId] ?? { allow: [], deny: [] };
    const next = {
      allow: before.allow.filter((name) => name !== key),
      deny: before.deny.filter((name) => name !== key),
    };
    if (choice === 'allow') next.allow = [...next.allow, key];
    if (choice === 'deny') next.deny = [...next.deny, key];
    setRows((state) => ({ ...state, [roleId]: next }));
    setError(null);
    try {
      await api.saveChannelPermissions(channelId, { roleId, allow: next.allow, deny: next.deny });
    } catch (err) {
      setRows((state) => ({ ...state, [roleId]: before }));
      setError(err instanceof Error ? err.message : 'That change was not saved.');
    }
  }

  return (
    <Modal
      title={`Permissions in #${channel.name}`}
      subtitle="Allow or deny a power for a role. Neutral follows the server role, and a deny always wins."
      width="max-w-lg"
      onClose={closeModal}
    >
      <div className="space-y-3">
        {loading ? <p className="text-xs text-slate-400">Reading the current rules…</p> : null}
        {roles.map((role) => (
          <div key={role.id} className="rounded-lg border border-ink-700 bg-ink-850/60 p-3">
            <div className="flex items-center gap-2">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: role.color }}
              />
              <span className="truncate text-sm font-medium text-slate-200">{role.name}</span>
            </div>
            <div className="mt-2 grid gap-2 sm:grid-cols-3">
              {CHANNEL_PERMISSIONS.map((permission) => {
                const choice = choiceFor(role.id, permission.key);
                const options: { value: ChannelChoice; icon: ReactNode; title: string }[] = [
                  { value: 'allow', icon: <Check size={13} />, title: 'Allow' },
                  { value: 'neutral', icon: <Minus size={13} />, title: 'Neutral' },
                  { value: 'deny', icon: <X size={13} />, title: 'Deny' },
                ];
                return (
                  <div key={permission.key} className="min-w-0">
                    <p className="mb-1 truncate text-[11px] text-slate-500">{permission.label}</p>
                    <div className="inline-flex overflow-hidden rounded-lg border border-ink-650">
                      {options.map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          title={`${permission.label}: ${option.title}`}
                          aria-label={`${permission.label}: ${option.title}`}
                          aria-pressed={choice === option.value}
                          onClick={() => void pick(role.id, permission.key, option.value)}
                          className={`px-2 py-1 text-slate-400 transition ${
                            choice === option.value
                              ? option.value === 'allow'
                                ? 'bg-emerald-500/20 text-emerald-200'
                                : option.value === 'deny'
                                  ? 'bg-rose-500/20 text-rose-200'
                                  : 'bg-ink-700 text-slate-200'
                              : 'hover:bg-ink-700/60 hover:text-slate-200'
                          }`}
                        >
                          {option.icon}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}

        <p className="flex items-start gap-1.5 rounded-lg border border-ink-700 bg-ink-850/60 px-3 py-2 text-[11px] text-slate-500">
          <ShieldCheck size={13} className="mt-0.5 shrink-0" />
          The owner and admins always keep access to every channel.
        </p>

        {error ? (
          <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {error}
          </p>
        ) : null}

        <div className="flex justify-end">
          <Button type="button" onClick={closeModal}>
            Done
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/* --------------------------------------------------------- custom status */

const STATUS_EMOJI = ['😀', '🎮', '🎧', '💻', '📚', '☕', '🏃', '✨'];

function CustomStatusModal() {
  const user = useApp((state) => state.user);
  const [emoji, setEmoji] = useState(user?.customStatus?.emoji ?? '');
  const [text, setText] = useState(user?.customStatus?.text ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const hasStatus = Boolean(user?.customStatus?.text || user?.customStatus?.emoji);

  async function save(wanted = { emoji, text }) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { user: updated } = await api.updateMe({
        customStatusText: wanted.text.trim(),
        customStatusEmoji: wanted.emoji.trim(),
      });
      store.set((state) => ({
        user: state.user?.id === updated.id ? { ...state.user, ...updated } : state.user,
        guilds: state.guilds.map((guild) => ({
          ...guild,
          members: guild.members.map((member) =>
            member.id === updated.id ? { ...member, ...updated, role: member.role } : member,
          ),
        })),
      }));
      toast(
        updated.customStatus ? 'Custom status saved.' : 'Custom status cleared.',
        'success',
      );
      closeModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save your status.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Set custom status"
      subtitle="Show a short message or emoji under your name."
      width="max-w-sm"
      onClose={closeModal}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
        className="space-y-4"
      >
        <div>
          <span className="mb-2 block text-xs font-bold uppercase tracking-[0.02em] text-[#b5bac1]">
            Status
          </span>
          <div className="flex gap-2">
            <input
              aria-label="Status emoji"
              value={emoji}
              onChange={(event) => setEmoji(event.target.value)}
              placeholder="😀"
              maxLength={32}
              className="w-16 shrink-0 rounded-[3px] border border-ink-900 bg-ink-900 px-1 py-2.5 text-center text-lg text-[#dbdee1] placeholder:text-ink-500 transition focus:border-tide-400 focus:outline-none focus:ring-1 focus:ring-tide-400"
            />
            <input
              aria-label="Status text"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="What's happening?"
              maxLength={128}
              className={`${inputClass} min-w-0`}
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5" aria-label="Pick an emoji">
          {STATUS_EMOJI.map((choice) => (
            <button
              key={choice}
              type="button"
              aria-label={`Use ${choice}`}
              aria-pressed={emoji === choice}
              onClick={() => setEmoji(choice)}
              className={`h-8 w-8 rounded-lg border text-lg transition ${
                emoji === choice
                  ? 'border-tide-400 bg-tide-500/20'
                  : 'border-ink-700 bg-ink-900/60 hover:border-ink-500'
              }`}
            >
              {choice}
            </button>
          ))}
        </div>

        <p className="text-[11px] leading-relaxed text-ink-400">
          Up to 128 characters. Leave both boxes empty and save to clear it.
        </p>

        {error ? (
          <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {error}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          {hasStatus ? (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => void save({ emoji: '', text: '' })}
            >
              Clear status
            </Button>
          ) : (
            <span />
          )}
          <div className="ml-auto flex gap-2">
            <Button type="button" variant="subtle" onClick={closeModal}>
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
