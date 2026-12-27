import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Phone, PhoneOff } from 'lucide-react';
import { bumpMissedCalls, dismissDmCall, setActiveDm, store, toast, useApp } from '../../lib/store';
import { api } from '../../lib/api';
import {
  askNotifyPermission,
  desktopCallRings,
  desktopRingsCalls,
  notifyEnabled,
  subscribeDesktopCallRing,
} from '../../lib/notify';
import { joinVoice, leaveVoice } from '../../lib/socket';
import { soundsEnabled, startRinging, stopRinging, subscribeSounds } from '../../lib/sounds';
import { setCallDialing } from '../../lib/voice';
import { Avatar } from '../ui';
import { useDialogFocus } from '../../lib/dialogFocus';
import { LiveEq } from '../liveEq';
import { dmTitle } from './shared';

const NO_ROOM: { userId: string }[] = [];

/** The floating incoming call dialog, with focus kept inside it. */
function IncomingCallDialog({
  currentId,
  name,
  avatarUrl,
  avatarColor,
  subtitle,
  group,
  waiting,
  onAccept,
  onDecline,
}: {
  currentId: string;
  name: string;
  avatarUrl?: string | null;
  avatarColor: string;
  subtitle: string;
  group: boolean;
  waiting: number;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  useDialogFocus(dialogRef, {
    onEscape: onDecline,
    initialFocus: () => acceptRef.current,
  });
  return (
    <div
      data-call-incoming
      data-call-id={currentId}
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/65 p-4 backdrop-blur-md"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Incoming call"
        tabIndex={-1}
        className="relative w-full max-w-[400px] overflow-hidden rounded-3xl border border-white/10 bg-[#111318] shadow-[0_32px_90px_-30px_rgba(0,0,0,1)] outline-none"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_0%,rgba(16,185,129,0.26),transparent_48%),radial-gradient(circle_at_100%_100%,rgba(99,102,241,0.2),transparent_52%)]"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -right-12 -top-14 h-44 w-44 animate-call-drift rounded-full bg-emerald-400/15 blur-3xl"
        />
        <div className="relative flex items-center justify-between px-4 pb-1 pt-3.5">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300/20 bg-emerald-400/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-[0.16em] text-emerald-300">
            <LiveEq active bars={3} tone="bg-emerald-300" />
            Incoming call
          </span>
          <span className="rounded-full border border-white/10 bg-black/25 px-2.5 py-0.5 text-[10px] font-semibold text-slate-300">
            {group ? 'Group' : 'Voice'}
          </span>
        </div>
        <div className="relative flex flex-col items-center px-5 pb-5 pt-3 text-center">
          <span className="relative flex h-24 w-24 items-center justify-center">
            <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400/20" />
            <span className="absolute inset-1 rounded-full border border-emerald-300/30" />
            <span className="relative rounded-full bg-gradient-to-br from-emerald-300 via-teal-400 to-indigo-500 p-[3px] shadow-[0_0_40px_-8px_rgba(52,211,153,0.55)]">
              <span className="block rounded-full bg-[#111318] p-[3px]">
                <Avatar name={name} color={avatarColor} size={70} src={avatarUrl} />
              </span>
            </span>
          </span>
          <p className="mt-4 max-w-full truncate text-xl font-bold tracking-tight text-white">
            {name} is calling
          </p>
          <p className="mt-1 max-w-full truncate text-sm text-slate-400">{subtitle}</p>
          {waiting > 0 ? (
            <p className="mt-2 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 text-[11px] text-slate-400">
              {waiting} more {waiting === 1 ? 'call is' : 'calls are'} waiting
            </p>
          ) : null}
          <div className="mt-5 flex w-full items-center justify-center gap-8">
            <div className="flex w-[92px] flex-col items-center gap-1.5">
              <button
                type="button"
                onClick={onDecline}
                title="Decline"
                aria-label="Decline"
                className="flex h-14 w-14 items-center justify-center rounded-full border border-white/10 bg-gradient-to-b from-[#e24046] to-[#c22c31] text-white shadow-[0_14px_30px_-12px_rgba(218,55,60,0.95)] transition hover:scale-105 hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 focus-visible:ring-offset-2 focus-visible:ring-offset-[#111318]"
              >
                <PhoneOff size={22} />
              </button>
              <span className="text-xs font-medium text-slate-400">Decline</span>
            </div>
            <div className="flex w-[92px] flex-col items-center gap-1.5">
              <button
                ref={acceptRef}
                type="button"
                onClick={onAccept}
                title="Accept"
                aria-label="Accept"
                className="flex h-14 w-14 items-center justify-center rounded-full border border-white/10 bg-gradient-to-b from-[#2f9e5b] to-[#1f7a44] text-white shadow-[0_14px_30px_-12px_rgba(36,128,70,0.95)] transition hover:scale-105 hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 focus-visible:ring-offset-2 focus-visible:ring-offset-[#111318]"
              >
                <Phone size={22} />
              </button>
              <span className="text-xs font-medium text-slate-400">Accept</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Rings for any call, not only the conversation on screen. The timer for a
 * missed call also lives here, so a call cannot ring forever in a hidden tab.
 * A Discord-style incoming call dialog names the caller and the conversation,
 * with Decline and Accept, wherever the person is in the app.
 */
export function CallRinger() {
  const calls = useApp((state) => state.dmCalls);
  const dms = useApp((state) => state.dms);
  const voice = useApp((state) => state.voice);
  const view = useApp((state) => state.view);
  const activeDmId = useApp((state) => state.activeDmId);
  const selfId = useApp((state) => state.user?.id ?? null);
  const timers = useRef(new Map<string, number>());
  const shownPopups = useRef(new Set<string>());
  const live = Object.entries(calls).filter(([dmId]) => voice.channelId !== `dm:${dmId}`);
  const liveKey = live
    .map(([dmId]) => dmId)
    .sort()
    .join(',');
  const [currentId, current] = live[0] ?? [];
  // The ringback belongs to the person who started the call, for the whole
  // wait until someone answers. A person who stays in the room after others
  // leave is not calling anyone, so their ring stays quiet.
  const dialingDmId = useApp((state) => state.voice.dialingDmId);
  const dialingRoom = dialingDmId ? `dm:${dialingDmId}` : null;
  const dialingMembers = useApp((state) =>
    dialingRoom ? (state.voiceRooms[dialingRoom] ?? NO_ROOM) : NO_ROOM,
  );
  const outgoing =
    Boolean(dialingRoom) &&
    voice.channelId === dialingRoom &&
    !dialingMembers.some((entry) => entry.userId !== selfId);

  const soundOn = useSyncExternalStore(subscribeSounds, soundsEnabled);
  const ringMode: 'incoming' | 'outgoing' | null =
    live.length > 0 ? 'incoming' : outgoing ? 'outgoing' : null;
  // New desktop shells ring incoming calls in their own popup window, so the
  // page stays quiet there. Browser tabs, older shells, and a shell whose call
  // popup failed still ring here, so an incoming call is never silent.
  const currentTag = currentId ? `call:${currentId}` : '';
  const desktopOk = useSyncExternalStore(subscribeDesktopCallRing, () =>
    desktopCallRings(currentTag),
  );
  const nativeRing = ringMode === 'incoming' && desktopRingsCalls() && notifyEnabled() && desktopOk;
  useEffect(() => {
    if (ringMode && soundOn && !nativeRing) startRinging(ringMode);
    else stopRinging();
    return () => stopRinging();
  }, [ringMode, soundOn, nativeRing]);

  // Close the Windows call popup as soon as its call is joined, ignored or
  // ended. A popup must not stay on screen for a call that is already over.
  useEffect(() => {
    const now = new Set(liveKey ? liveKey.split(',') : []);
    const bridge = (window as Window & { coveDesktop?: { dismissCallNotice?: (tag: string) => void } })
      .coveDesktop;
    for (const dmId of shownPopups.current) {
      if (!now.has(dmId)) bridge?.dismissCallNotice?.(`call:${dmId}`);
    }
    shownPopups.current = now;
  }, [liveKey]);

  useEffect(
    () => () => {
      const bridge = (window as Window & { coveDesktop?: { dismissCallNotice?: (tag: string) => void } })
        .coveDesktop;
      for (const dmId of shownPopups.current) bridge?.dismissCallNotice?.(`call:${dmId}`);
    },
    [],
  );

  // An outgoing call that nobody answers ends on its own, wherever the
  // caller is in the app. This timer lives here so it survives view changes.
  useEffect(() => {
    if (!dialingDmId) return;
    const entry = store.get().dms.find((item) => item.dm.id === dialingDmId);
    const isGroup = Boolean(entry?.dm.isGroup);
    const name = entry?.dm.peer?.displayName ?? 'They';
    // The server records the missed call at 30 seconds and ends an unanswered
    // direct call. These timers are the fallback for a lost event, so they
    // wait a little longer and never cut the server timer short.
    const timer = window.setTimeout(() => {
      if (store.get().voice.dialingDmId !== dialingDmId) return;
      const room = store.get().voiceRooms[`dm:${dialingDmId}`] ?? [];
      const me = store.get().user?.id;
      if (room.some((member) => member.userId !== me)) return;
      setCallDialing(null);
      leaveVoice();
      toast(isGroup ? 'No one answered the group call.' : `${name} did not answer.`, 'info');
    }, isGroup ? 32_000 : 35_000);
    return () => window.clearTimeout(timer);
  }, [dialingDmId]);

  // A joined call is not a missed call. Dismiss it and clear its timer.
  useEffect(() => {
    for (const dmId of Object.keys(calls)) {
      if (voice.channelId === `dm:${dmId}`) dismissDmCall(dmId);
    }
  }, [calls, voice.channelId]);

  useEffect(() => {
    for (const dmId of Object.keys(calls)) {
      if (voice.channelId === `dm:${dmId}` || timers.current.has(dmId)) continue;
      const entry = store.get().dms.find((item) => item.dm.id === dmId);
      const isGroup = Boolean(entry?.dm.isGroup);
      // The server records the missed call and sends `dm:missed` at 30
      // seconds; for a direct call it also ends the call for both people.
      // This local timer is the fallback if those events are lost. A group
      // ring card stops after 30 seconds; a direct ring card waits 35
      // seconds, then ends the call and refreshes the missed list.
      const timer = window.setTimeout(() => {
        timers.current.delete(dmId);
        dismissDmCall(dmId);
        if (!isGroup) {
          void api.declineCall(dmId);
          bumpMissedCalls();
        }
      }, isGroup ? 30_000 : 35_000);
      timers.current.set(dmId, timer);
    }
    for (const [dmId, timer] of timers.current) {
      if (!calls[dmId]) {
        window.clearTimeout(timer);
        timers.current.delete(dmId);
      }
    }
  }, [calls, voice.channelId]);

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const timer of map.values()) window.clearTimeout(timer);
      map.clear();
    };
  }, []);

  if (!currentId || !current) return null;
  // The open conversation shows its own ring banner at the top of the thread.
  // Keep this dialog for every other view, so Accept is not drawn twice.
  if (view === 'dms' && activeDmId === currentId) return null;
  const dm = dms.find((entry) => entry.dm.id === currentId)?.dm;
  const peer = dm?.peer;
  const isGroup = Boolean(dm?.isGroup);
  const title = dm ? dmTitle(dm, selfId) : '';

  return (
    <IncomingCallDialog
      currentId={currentId}
      name={current.displayName}
      avatarUrl={current.avatarUrl}
      avatarColor={current.avatarColor}
      subtitle={
        isGroup && dm
          ? `Group call · ${title}`
          : `Direct message${peer ? ` · @${peer.username}` : ''}`
      }
      group={isGroup}
      waiting={live.length - 1}
      onAccept={() => {
        askNotifyPermission();
        setActiveDm(currentId);
        void joinVoice(`dm:${currentId}`);
      }}
      onDecline={() => {
        dismissDmCall(currentId);
        const entry = store.get().dms.find((item) => item.dm.id === currentId);
        if (!entry?.dm.isGroup) void api.declineCall(currentId);
      }}
    />
  );
}
