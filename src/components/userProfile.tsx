import { useEffect, useRef, useState } from 'react';
import {
  AtSign,
  Ban,
  Check,
  Clock,
  Copy,
  Crown,
  Flag,
  Gavel,
  LogOut,
  MessageSquare,
  Pencil,
  Plus,
  Shield,
  UserMinus,
  UserPlus,
  X,
} from 'lucide-react';
import { closeModal, openModal, refreshFriends, store, toast, useApp } from '../lib/store';
import { api } from '../lib/api';
import type { GuildMember, User } from '../lib/types';
import { lastSeenLabel, shownPresence } from '../lib/presence';
import { useNow } from '../lib/useNow';
import { Avatar, Banner, Button, STATUS_LABEL } from './ui';
import { PlanBadge } from './support';
import { blockPerson, copyText, openDmWith } from './layout/actions';
import {
  acceptFriendRequest,
  banPerson,
  friendRelation,
  giveServerTo,
  kickPerson,
  moderationRights,
  removeFriendLink,
  sendFriendRequest,
  setPersonRole,
  timeoutPerson,
  togglePersonRole,
} from './userActions';
import { BASE_ROLE_IDS, TIMEOUT_CHOICES } from './guildSettings/shared';
import { customStatusLabel } from '../lib/customStatus';
import { useDialogFocus } from '../lib/dialogFocus';

/** One profile card for chat, the member list and direct messages. */
export function UserProfileModal({
  userId,
  guildId,
  snapshot,
}: {
  userId: string;
  guildId?: string;
  snapshot?: User;
}) {
  const me = useApp((state) => state.user);
  const guilds = useApp((state) => state.guilds);
  const friends = useApp((state) => state.friends);
  const dms = useApp((state) => state.dms);
  const presence = useApp((state) => state.presence);
  const canMention = useApp(
    (state) =>
      state.view === 'guild' &&
      state.guilds
        .find((entry) => entry.id === state.activeGuildId)
        ?.channels.find((entry) => entry.id === state.activeChannelId)?.type === 'forum' ||
      state.view === 'guild' &&
        (state.guilds
          .find((entry) => entry.id === state.activeGuildId)
          ?.channels.find((entry) => entry.id === state.activeChannelId)?.type === 'text'),
  );
  const lastSeen = useApp((state) => state.lastSeenAt);
  const stale = useApp((state) => state.presenceStale);
  const serverOffset = useApp((state) => state.serverOffset);
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [timeoutMinutes, setTimeoutMinutes] = useState(60);
  const [nicknameDraft, setNicknameDraft] = useState('');
  const [nicknameBusy, setNicknameBusy] = useState(false);
  const profileRef = useRef<HTMLDivElement>(null);
  useDialogFocus(profileRef, { onEscape: closeModal });

  // Only the server the card was opened from can moderate. A profile opened
  // from a direct message belongs to no server, even when you share one.
  const guild = guildId
    ? guilds.find((entry) => entry.id === guildId && entry.members.some((m) => m.id === userId)) ?? null
    : null;
  const member = guild?.members.find((entry) => entry.id === userId) ?? null;
  const dmPeer = dms.find((entry) => entry.dm.peer?.id === userId)?.dm.peer ?? null;
  const dmMember =
    dms.flatMap((entry) => entry.dm.members ?? []).find((entry) => entry.id === userId) ?? null;
  const friend = friends?.friends.find((entry) => entry.id === userId) ?? null;
  const incoming = friends?.incoming.find((entry) => entry.user.id === userId)?.user ?? null;
  const outgoing = friends?.outgoing.find((entry) => entry.user.id === userId)?.user ?? null;
  const person: GuildMember | User | null =
    member ?? dmPeer ?? dmMember ?? friend ?? incoming ?? outgoing ?? snapshot ?? null;

  useEffect(() => {
    if (!friends) void refreshFriends();
  }, [friends]);

  const currentNickname = member?.nickname ?? '';
  useEffect(() => {
    setNicknameDraft(currentNickname);
  }, [userId, guildId, currentNickname]);

  if (!person) return null;

  const self = person.id === me?.id;
  const rights = moderationRights(guild, person.id, me?.id ?? null);
  const relation = friendRelation(person.id);
  const status = shownPresence(presence, person, me?.id);
  const kept = Boolean(stale[person.id]);
  const customStatus = customStatusLabel(person.customStatus);
  const seen = guild && (status === 'offline' || kept)
    ? lastSeenLabel(lastSeen[person.id], now + serverOffset)
    : null;
  const timedOut = (rights.target?.timeoutUntil ?? 0) > Date.now();
  const sharedServers = guilds.filter((entry) => entry.members.some((m) => m.id === person.id));
  const role = rights.target?.role;
  const roleLabel = role === 'owner' ? 'Owner' : role === 'admin' ? 'Admin' : 'Member';
  const madeRoles = (guild?.roles ?? []).filter((entry) =>
    rights.target?.roleIds?.includes(entry.id),
  );
  const allMadeRoles = (guild?.roles ?? []).filter(
    (entry) => !BASE_ROLE_IDS.includes(entry.id),
  );

  const friendLabel =
    relation === 'friend'
      ? 'Remove friend'
      : relation === 'incoming'
        ? 'Accept request'
        : relation === 'outgoing'
          ? 'Cancel request'
          : 'Add friend';
  const FriendIcon =
    relation === 'friend'
      ? UserMinus
      : relation === 'incoming'
        ? Check
        : relation === 'none'
          ? UserPlus
          : X;

  async function friendAction() {
    if (busy) return;
    setBusy(true);
    if (relation === 'none') await sendFriendRequest(person!);
    else if (relation === 'incoming') await acceptFriendRequest(person!);
    else if (relation === 'outgoing') await removeFriendLink(person!);
    else {
      if (!window.confirm(`Remove ${person!.displayName} from your friends?`)) {
        setBusy(false);
        return;
      }
      await removeFriendLink(person!);
    }
    setBusy(false);
  }

  async function act(run: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await run();
    } finally {
      setBusy(false);
    }
  }

  const canEditNickname = Boolean(
    guild &&
      member &&
      (self || ((guild.role === 'owner' || guild.role === 'admin') && member.role !== 'owner')),
  );

  async function saveNickname(value: string | null) {
    if (!guild || !member || nicknameBusy) return;
    setNicknameBusy(true);
    try {
      const result = await api.setMemberNickname(guild.id, person!.id, value);
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === guild.id
            ? {
                ...entry,
                members: entry.members.map((item) =>
                  item.id === person!.id ? { ...item, ...result.member } : item,
                ),
              }
            : entry,
        ),
      }));
      setNicknameDraft(result.nickname ?? '');
      toast(result.nickname ? 'Server nickname saved.' : 'Server nickname cleared.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save the nickname.', 'error');
    }
    setNicknameBusy(false);
  }

  return (
    <div
      className="fixed inset-0 z-[75] flex items-center justify-center overflow-y-auto bg-ink-950/75 p-3 backdrop-blur-sm"
      onClick={closeModal}
    >
      <div
        ref={profileRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`${person.displayName}'s profile`}
        onClick={(event) => event.stopPropagation()}
        className="my-auto w-full max-w-sm overflow-hidden rounded-lg border border-ink-900 bg-ink-850 shadow-panel"
      >
        <div className="relative">
          <Banner src={person.bannerUrl} color={person.avatarColor} height={104} />
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-ink-850 via-ink-850/60 to-transparent" />
          <button
            type="button"
            onClick={closeModal}
            aria-label="Close profile"
            className="absolute right-2.5 top-2.5 z-20 rounded-lg bg-ink-950/60 p-1.5 text-slate-300 backdrop-blur transition hover:bg-ink-950 hover:text-white"
          >
            <X size={16} />
          </button>
        </div>

        <div className="relative z-10 -mt-9 flex items-end gap-3 px-4">
          <span className="rounded-full ring-4 ring-ink-850">
            <Avatar
              name={person.displayName}
              color={person.avatarColor}
              size={64}
              status={status}
              muted={kept}
              src={person.avatarUrl}
            />
          </span>
          <div className="min-w-0 flex-1 pb-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="truncate text-base font-semibold text-white">{person.displayName}</p>
              {person.isBot ? (
                <span className="rounded bg-white/10 px-1 py-px text-[9px] font-bold tracking-wide text-slate-400">
                  BOT
                </span>
              ) : null}
              <PlanBadge plan={person.plan} />
              {role ? (
                <span className="flex items-center gap-1 rounded bg-white/[0.06] px-1.5 py-px text-[10px] font-semibold text-slate-300">
                  {role === 'owner' ? <Crown size={9} /> : role === 'admin' ? <Shield size={9} /> : null}
                  {roleLabel}
                </span>
              ) : null}
            </div>
            <p className="truncate text-xs text-slate-400">@{person.username}</p>
          </div>
        </div>

        <div className="max-h-[calc(100dvh-14rem)] overflow-y-auto px-4 pb-4">
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
            <span className="flex items-center gap-1">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  status === 'online'
                    ? 'bg-tide-400'
                    : status === 'idle'
                      ? 'bg-amber-400'
                      : status === 'dnd'
                        ? 'bg-rose-400'
                        : 'bg-slate-600'
                }`}
              />
              {STATUS_LABEL[status]}
            </span>
            {seen ? <span>{seen}</span> : null}
            {relation === 'friend' ? <span className="text-tide-300">Friend</span> : null}
            {relation === 'incoming' ? <span className="text-amber-300">Asked to be your friend</span> : null}
            {relation === 'outgoing' ? <span className="text-amber-300">Friend request sent</span> : null}
          </div>

          {customStatus ? (
            <p className="mt-2 truncate text-sm text-[#dbdee1]" title={customStatus}>
              {customStatus}
            </p>
          ) : null}

          {person.bio ? (
            <p className="mt-3 rounded-lg border border-ink-700 bg-ink-900/50 p-3 text-xs leading-relaxed text-slate-300">
              {person.bio}
            </p>
          ) : (
            <p className="mt-3 rounded-lg border border-ink-700/60 bg-ink-900/30 p-3 text-xs text-slate-600">
              No bio yet.
            </p>
          )}

          {guild && member && canEditNickname ? (
            <section className="mt-3 rounded-lg border border-ink-700 bg-ink-900/40 p-3">
              <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                Server nickname · {guild.name}
              </p>
              <p className="mt-1 text-[10px] leading-relaxed text-slate-500">
                Shown only in this server. Leave it empty to use the account name.
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <input
                  value={nicknameDraft}
                  onChange={(event) => setNicknameDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void saveNickname(nicknameDraft.trim() || null);
                    }
                  }}
                  maxLength={32}
                  placeholder="Use display name"
                  aria-label={`Nickname for ${person.displayName} in ${guild.name}`}
                  className="min-w-0 flex-1 rounded-[4px] border border-ink-600 bg-ink-900 px-2 py-1.5 text-xs text-slate-200 outline-none placeholder:text-slate-600 focus:border-tide-500/60"
                />
                <Button
                  variant="subtle"
                  className="px-2.5 py-1.5 text-xs"
                  disabled={
                    nicknameBusy || nicknameDraft.trim() === (member.nickname ?? '').trim()
                  }
                  onClick={() => void saveNickname(nicknameDraft.trim() || null)}
                >
                  {nicknameBusy ? 'Saving…' : 'Save'}
                </Button>
                {member.nickname ? (
                  <Button
                    variant="ghost"
                    className="px-2 py-1.5 text-xs"
                    disabled={nicknameBusy}
                    onClick={() => void saveNickname(null)}
                  >
                    Clear
                  </Button>
                ) : null}
              </div>
            </section>
          ) : null}

          {madeRoles.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {madeRoles.map((entry) => (
                <span
                  key={entry.id}
                  className="rounded-full border border-ink-600 bg-ink-900/60 px-2 py-0.5 text-[10px] font-medium text-slate-300"
                  style={{ color: entry.color }}
                >
                  {entry.name}
                </span>
              ))}
            </div>
          ) : null}

          {sharedServers.length > 1 ? (
            <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
              In {sharedServers.length} servers with you:{' '}
              {sharedServers.map((entry) => entry.name).join(', ')}
            </p>
          ) : null}

          <div className="mt-4 flex gap-2">
            {!self &&
            !person.isBot &&
            (relation === 'friend' || Boolean(dmPeer) || sharedServers.length > 0) ? (
              <Button
                className="flex-1"
                onClick={() => {
                  closeModal();
                  void openDmWith(person.id);
                }}
              >
                <MessageSquare size={15} /> Message
              </Button>
            ) : null}
            {!self && !person.isBot ? (
              <Button
                variant={relation === 'friend' || relation === 'outgoing' ? 'subtle' : 'primary'}
                className={`flex-1 ${
                  relation === 'friend' ? 'text-rose-300 hover:bg-rose-500/10' : ''
                }`}
                disabled={busy}
                onClick={() => void friendAction()}
              >
                <FriendIcon size={15} /> {busy ? 'Saving…' : friendLabel}
              </Button>
            ) : null}
            {self ? (
              <Button
                className="flex-1"
                onClick={() => openModal({ kind: 'user-settings' })}
              >
                <Pencil size={15} /> Edit profile
              </Button>
            ) : null}
          </div>

          <div className="mt-2 grid grid-cols-2 gap-2">
            {guild && canMention ? (
              <Button
                variant="ghost"
                className="border border-ink-700 text-xs"
                onClick={() => {
                  closeModal();
                  window.dispatchEvent(
                    new CustomEvent('cove:mention', { detail: { name: person.username } }),
                  );
                  toast('Mention added.', 'success');
                }}
              >
                <AtSign size={14} /> Mention
              </Button>
            ) : null}
            <Button
              variant="ghost"
              className="border border-ink-700 text-xs"
              onClick={() => void copyText(person.username, 'Username copied.')}
            >
              <Copy size={14} /> Copy username
            </Button>
            {!self ? (
              <Button
                variant="ghost"
                className="border border-ink-700 text-xs"
                onClick={() => {
                  closeModal();
                  openModal({
                    kind: 'report',
                    target: { userId: person.id, label: `@${person.username}` },
                  });
                }}
              >
                <Flag size={14} /> Report
              </Button>
            ) : null}
            {!self ? (
              <Button
                variant="ghost"
                className="border border-rose-500/20 text-xs text-rose-300"
                onClick={() => {
                  closeModal();
                  void blockPerson(person.id, person.displayName);
                }}
              >
                <Ban size={14} /> Block
              </Button>
            ) : null}
          </div>

          {person.isBot ? (
            <p className="mt-3 rounded-lg border border-ink-700 bg-ink-900/40 p-2.5 text-[11px] leading-relaxed text-slate-500">
              Bots can send messages but cannot be friends, admins or server owners.
            </p>
          ) : null}

          {guild && rights.canTimeout && rights.target ? (
            <section className="mt-4 border-t border-ink-700 pt-3">
              <p className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                <Clock size={11} /> Moderation
              </p>
              <div className="flex gap-2">
                <select
                  value={timeoutMinutes}
                  onChange={(event) => setTimeoutMinutes(Number(event.target.value))}
                  className="min-w-0 flex-1 rounded-[4px] border border-ink-600 bg-ink-900 px-2 py-1.5 text-xs text-slate-200 outline-none focus:border-tide-500/60"
                  aria-label="Timeout length"
                >
                  {TIMEOUT_CHOICES.map((choice) => (
                    <option key={choice.minutes} value={choice.minutes}>
                      {choice.label}
                    </option>
                  ))}
                </select>
                <Button
                  variant="subtle"
                  className="px-3 py-1.5 text-xs"
                  disabled={busy}
                  onClick={() =>
                    void act(() => timeoutPerson(guild, rights.target!, timeoutMinutes))
                  }
                >
                  Timeout
                </Button>
                {timedOut ? (
                  <Button
                    variant="ghost"
                    className="px-2 py-1.5 text-xs text-amber-300"
                    disabled={busy}
                    onClick={() => void act(() => timeoutPerson(guild, rights.target!, 0))}
                  >
                    Clear
                  </Button>
                ) : null}
              </div>
              <div className="mt-2 grid gap-1.5">
                {rights.canKick ? (
                  <Button
                    variant="ghost"
                    className="w-full justify-start text-rose-300"
                    disabled={busy}
                    onClick={() => void act(() => kickPerson(guild, rights.target!))}
                  >
                    <LogOut size={15} /> Kick from server
                  </Button>
                ) : null}
                {rights.canBan ? (
                  <Button
                    variant="ghost"
                    className="w-full justify-start text-rose-300"
                    disabled={busy}
                    onClick={() => void act(() => banPerson(guild, rights.target!))}
                  >
                    <Gavel size={15} /> Ban from server
                  </Button>
                ) : null}
              </div>
            </section>
          ) : null}

          {guild && (rights.canManageRole || rights.canGiveServer) ? (
            <section className="mt-3 border-t border-ink-700 pt-3">
              <p className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                <Crown size={11} /> Owner tools
              </p>
              <div className="grid gap-1.5">
                {rights.canManageRole && rights.target && role === 'member' ? (
                  <Button
                    variant="ghost"
                    className="w-full justify-start"
                    onClick={() => void act(() => setPersonRole(guild, rights.target!, 'admin'))}
                  >
                    <Shield size={15} /> Make admin
                  </Button>
                ) : null}
                {rights.canManageRole && rights.target && role === 'admin' ? (
                  <Button
                    variant="ghost"
                    className="w-full justify-start"
                    onClick={() => void act(() => setPersonRole(guild, rights.target!, 'member'))}
                  >
                    <Shield size={15} /> Make member
                  </Button>
                ) : null}
                {rights.canGiveServer && rights.target ? (
                  <Button
                    variant="ghost"
                    className="w-full justify-start"
                    onClick={() => void act(() => giveServerTo(guild, rights.target!))}
                  >
                    <Crown size={15} /> Hand over the server
                  </Button>
                ) : null}
              </div>
            </section>
          ) : null}

          {guild && rights.canManageRole && rights.target ? (
            <section className="mt-3 border-t border-ink-700 pt-3">
              <p className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                <Shield size={11} /> Add a role
              </p>
              <div className="flex flex-wrap gap-1.5">
                {allMadeRoles.map((entry) => {
                  const has = (rights.target?.roleIds ?? []).includes(entry.id);
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      disabled={busy}
                      title={has ? `Take away ${entry.name}` : `Give ${entry.name}`}
                      onClick={() => void act(() => togglePersonRole(guild, rights.target!, entry))}
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-1 text-[11px] transition disabled:opacity-40 ${
                        has
                          ? 'border-tide-500/40 bg-tide-500/10 text-tide-200'
                          : 'border-ink-600 text-slate-300 hover:border-ink-500 hover:text-white'
                      }`}
                    >
                      {has ? <Check size={11} /> : <Plus size={11} />}
                      {entry.name}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => {
                    closeModal();
                    openModal({ kind: 'guild-settings', tab: 'roles' });
                  }}
                  className="inline-flex items-center gap-1 rounded-full border border-dashed border-ink-600 px-2 py-1 text-[11px] text-slate-400 transition hover:border-tide-500/50 hover:text-white"
                >
                  <Plus size={11} /> New role
                </button>
              </div>
              {allMadeRoles.length === 0 ? (
                <p className="mt-2 text-[10px] text-slate-600">
                  No made roles yet. Make one, then give it here.
                </p>
              ) : null}
            </section>
          ) : null}

          {madeRoles.length === 0 && role === 'member' && !person.isBot ? (
            <p className="mt-3 text-[10px] text-slate-600">No added roles.</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
