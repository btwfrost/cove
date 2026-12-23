import { useEffect, useRef } from 'react';
import { Phone, PhoneOff } from 'lucide-react';
import { dismissDmCall, setActiveDm, store, toast, useApp } from '../../lib/store';
import { api } from '../../lib/api';
import { askNotifyPermission } from '../../lib/notify';
import { joinVoice, leaveVoice } from '../../lib/socket';
import { startRinging, stopRinging } from '../../lib/sounds';
import { setCallDialing } from '../../lib/voice';
import { Avatar } from '../ui';
import { dmTitle } from './shared';

const NO_ROOM: { userId: string }[] = [];

/**
 * Rings for any call, not only the conversation on screen. The timer for a
 * missed call also lives here, so a call cannot ring forever in a hidden tab.
 * A small card names the caller and the conversation, with Join and Ignore,
 * wherever the person is in the app.
 */
export function CallRinger() {
  const calls = useApp((state) => state.dmCalls);
  const dms = useApp((state) => state.dms);
  const voice = useApp((state) => state.voice);
  const view = useApp((state) => state.view);
  const activeDmId = useApp((state) => state.activeDmId);
  const selfId = useApp((state) => state.user?.id ?? null);
  const timers = useRef(new Map<string, number>());
  const live = Object.entries(calls).filter(([dmId]) => voice.channelId !== `dm:${dmId}`);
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

  useEffect(() => {
    if (live.length > 0) startRinging('incoming');
    else if (outgoing) startRinging('outgoing');
    else stopRinging();
    return () => stopRinging();
  }, [live.length, outgoing]);

  // An outgoing call that nobody answers ends on its own, wherever the
  // caller is in the app. This timer lives here so it survives view changes.
  useEffect(() => {
    if (!dialingDmId) return;
    const entry = store.get().dms.find((item) => item.dm.id === dialingDmId);
    const isGroup = Boolean(entry?.dm.isGroup);
    const name = entry?.dm.peer?.displayName ?? 'They';
    const timer = window.setTimeout(() => {
      if (store.get().voice.dialingDmId !== dialingDmId) return;
      const room = store.get().voiceRooms[`dm:${dialingDmId}`] ?? [];
      const me = store.get().user?.id;
      if (room.some((member) => member.userId !== me)) return;
      setCallDialing(null);
      leaveVoice();
      toast(isGroup ? 'No one answered the group call.' : `${name} did not answer.`, 'info');
    }, isGroup ? 30_000 : 60_000);
    return () => window.clearTimeout(timer);
  }, [dialingDmId]);

  // A joined call is not a missed call. Dismiss it and clear its timer.
  useEffect(() => {
    for (const dmId of Object.keys(calls)) {
      if (voice.channelId === `dm:${dmId}`) dismissDmCall(dmId);
    }
  }, [calls, voice.channelId]);

  useEffect(() => {
    for (const [dmId, call] of Object.entries(calls)) {
      if (voice.channelId === `dm:${dmId}` || timers.current.has(dmId)) continue;
      const entry = store.get().dms.find((item) => item.dm.id === dmId);
      const isGroup = Boolean(entry?.dm.isGroup);
      // A group ring stops after 30 seconds. The server records the missed
      // call and sends a `dm:missed` event, so a closed tab, an offline
      // phone, a Do Not Disturb member and a reloaded page still get the
      // entry. A direct call keeps its 45-second ring.
      const timer = window.setTimeout(() => {
        timers.current.delete(dmId);
        dismissDmCall(dmId);
        if (!isGroup) {
          void api.declineCall(dmId);
          toast(`Missed call from ${call.displayName}.`, 'info');
        }
      }, isGroup ? 30_000 : 45_000);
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
  // Keep this floating card for every other view, so the Join button is not
  // drawn twice on one screen.
  if (view === 'dms' && activeDmId === currentId) return null;
  const dm = dms.find((entry) => entry.dm.id === currentId)?.dm;
  const peer = dm?.peer;
  const isGroup = Boolean(dm?.isGroup);
  const title = dm ? dmTitle(dm, selfId) : '';

  return (
    <div className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] right-4 z-[70] w-[min(330px,calc(100vw-2rem))] rounded-lg border border-ink-650 bg-ink-850/95 p-3 shadow-panel backdrop-blur md:bottom-4">
      <div className="flex items-center gap-3">
        <span className="relative">
          <Avatar
            name={current.displayName}
            color={current.avatarColor}
            size={40}
            src={current.avatarUrl}
            speaking
          />
          <span className="absolute -bottom-0.5 -right-0.5 h-3 w-3 animate-pulse rounded-full border-2 border-ink-850 bg-tide-400" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-white">{current.displayName} is calling</p>
          <p className="truncate text-[11px] text-slate-400">
            {isGroup && dm
              ? `Group call · ${title}`
              : `Direct message${peer ? ` · @${peer.username}` : ''}`}
          </p>
        </div>
      </div>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={() => {
            askNotifyPermission();
            setActiveDm(currentId);
            void joinVoice(`dm:${currentId}`);
          }}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-[4px] bg-tide-400 px-3 py-2 text-xs font-semibold text-white transition hover:bg-tide-500"
        >
          <Phone size={13} /> Join
        </button>
        <button
          type="button"
          onClick={() => {
            dismissDmCall(currentId);
            const entry = store.get().dms.find((item) => item.dm.id === currentId);
            if (!entry?.dm.isGroup) void api.declineCall(currentId);
          }}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-[4px] border border-ink-600 px-3 py-2 text-xs text-slate-300 transition hover:border-rose-500/50 hover:text-white"
        >
          <PhoneOff size={13} /> Ignore
        </button>
      </div>
      {live.length > 1 ? (
        <p className="mt-2 text-center text-[10px] text-slate-500">
          {live.length - 1} more {live.length === 2 ? 'call is' : 'calls are'} waiting
        </p>
      ) : null}
    </div>
  );
}
