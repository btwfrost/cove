// Presence, typing, ready frames and small account notices.
import { setPresence } from '../../chat';
import { refreshDms, store, toast } from '../../store';
import type { User, VoicePeer } from '../../types';
import { connectionState } from '../state';

export function handlePong() {
  if (connectionState.pingSentAt) {
    store.set({ ping: Math.round(performance.now() - connectionState.pingSentAt) });
  }
}

export function handleReady(payload: Record<string, unknown>) {
  // The server clock lets a last-seen label ignore a wrong browser clock.
  if (Number(payload.now) > 0) store.set({ serverOffset: Number(payload.now) - Date.now() });
  const presences =
    (payload.presences as { userId: string; status: string; at?: number; stale?: boolean }[]) ?? [];
  for (const entry of presences) {
    if (entry.status !== 'offline')
      setPresence(
        entry.userId,
        entry.status,
        Number(entry.at) || Date.now(),
        Boolean(entry.stale),
      );
  }
  type Seat = {
    channelId: string;
    userId: string;
    muted: boolean;
    deafened: boolean;
    stageRole?: 'speaker' | 'listener' | null;
    handRaised?: boolean;
  };
  const rooms: Record<string, VoicePeer[]> = {};
  for (const entry of (payload.voice as Seat[]) ?? []) {
    rooms[entry.channelId] = [
      ...(rooms[entry.channelId] ?? []),
      {
        userId: entry.userId,
        muted: entry.muted,
        deafened: entry.deafened,
        stageRole: entry.stageRole === 'speaker' || entry.stageRole === 'listener' ? entry.stageRole : null,
        handRaised: Boolean(entry.handRaised),
      },
    ];
  }
  store.set({ voiceRooms: rooms });
  // Re-read the DM list on every ready frame. A reconnect can miss call,
  // missed-call and invitation events, and the list carries the current
  // open group-call snapshot.
  void refreshDms();
}

export function handleReadyRegions(payload: Record<string, unknown>) {
  // Arrives after the first frame. It adds people and voice seats from
  // other regions without removing anything that is already here.
  if (Number(payload.now) > 0) store.set({ serverOffset: Number(payload.now) - Date.now() });
  const presences =
    (payload.presences as { userId: string; status: string; at?: number; stale?: boolean }[]) ?? [];
  for (const entry of presences) {
    if (entry.status !== 'offline')
      setPresence(
        entry.userId,
        entry.status,
        Number(entry.at) || Date.now(),
        Boolean(entry.stale),
      );
  }
  type Seat = {
    channelId: string;
    userId: string;
    muted: boolean;
    deafened: boolean;
    stageRole?: 'speaker' | 'listener' | null;
    handRaised?: boolean;
  };
  const entries = (payload.voice as Seat[]) ?? [];
  if (entries.length === 0) return;
  store.set((state) => {
    const voiceRooms = { ...state.voiceRooms };
    for (const entry of entries) {
      const room = voiceRooms[entry.channelId] ?? [];
      if (room.some((person) => person.userId === entry.userId)) continue;
      voiceRooms[entry.channelId] = [
        ...room,
        {
          userId: entry.userId,
          muted: entry.muted,
          deafened: entry.deafened,
          stageRole: entry.stageRole === 'speaker' || entry.stageRole === 'listener' ? entry.stageRole : null,
          handRaised: Boolean(entry.handRaised),
        },
      ];
    }
    return { voiceRooms };
  });
}

export function handlePresence(payload: Record<string, unknown>) {
  setPresence(
    String(payload.userId),
    String(payload.status),
    Number(payload.at) || Date.now(),
  );
}

export function handleUserUpdate(payload: Record<string, unknown>) {
  const user = payload.user as User;
  store.set((state) => ({
    user:
      state.user?.id === user.id
        ? { ...state.user, ...user, email: state.user.email, emailVerified: state.user.emailVerified, pendingEmail: state.user.pendingEmail }
        : state.user,
    guilds: state.guilds.map((guild) => ({
      ...guild,
      members: guild.members.map((member) =>
        member.id === user.id ? { ...member, ...user, role: member.role } : member,
      ),
    })),
    friends: state.friends
      ? {
          friends: state.friends.friends.map((one) =>
            one.id === user.id ? { ...one, ...user } : one,
          ),
          incoming: state.friends.incoming.map((one) =>
            one.user.id === user.id ? { ...one, user: { ...one.user, ...user } } : one,
          ),
          outgoing: state.friends.outgoing.map((one) =>
            one.user.id === user.id ? { ...one, user: { ...one.user, ...user } } : one,
          ),
        }
      : null,
    dms: state.dms.map((entry) => {
      if (!entry.dm.isGroup && entry.dm.peer?.id === user.id) {
        return { ...entry, dm: { ...entry.dm, peer: { ...entry.dm.peer, ...user } } };
      }
      if (entry.dm.isGroup && entry.dm.members?.some((member) => member.id === user.id)) {
        return {
          ...entry,
          dm: {
            ...entry.dm,
            members: entry.dm.members.map((member) =>
              member.id === user.id ? { ...member, ...user } : member,
            ),
          },
        };
      }
      return entry;
    }),
  }));
}

export function handleTyping(payload: Record<string, unknown>) {
  const channelId = String(payload.channelId);
  const userId = String(payload.userId);
  const displayName = String(payload.displayName ?? 'Someone');
  const state = store.get();
  if (state.activeChannelId !== channelId) return;
  const existing = (state.typing[channelId] ?? []).filter((entry) => entry.userId !== userId);
  store.set({
    typing: {
      ...state.typing,
      [channelId]: [...existing, { userId, displayName, until: Date.now() + 6000 }],
    },
  });
}

export function handleSecurityAlert(payload: Record<string, unknown>) {
  const device = String(payload.device ?? 'a new device');
  toast(`New sign-in: ${device}.`, 'info');
}
