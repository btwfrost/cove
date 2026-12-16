// Voice room and WebRTC signalling events.
import { playSound } from '../../sounds';
import { store, toast } from '../../store';
import {
  handleSignal,
  leaveVoice,
  onRemoteJoined,
  onRemoteLeft,
  onServerJoined,
} from '../../voice';

export function handleVoiceJoin(payload: Record<string, unknown>) {
  const channelId = String(payload.channelId);
  const userId = String(payload.userId);
  const muted = Boolean(payload.muted);
  const deafened = Boolean(payload.deafened);
  store.set((state) => {
    const room = (state.voiceRooms[channelId] ?? []).filter((p) => p.userId !== userId);
    return {
      voiceRooms: { ...state.voiceRooms, [channelId]: [...room, { userId, muted, deafened }] },
    };
  });
  if (store.get().voice.channelId === channelId) {
    onRemoteJoined(userId);
    if (store.get().user?.id !== userId) playSound('join');
  }
}

export function handleVoiceLeave(payload: Record<string, unknown>) {
  const channelId = String(payload.channelId);
  const userId = String(payload.userId);
  const mine = store.get();
  if (mine.user?.id === userId && mine.voice.channelId === channelId) {
    // A moderator removed us. Leave the call locally too, so the
    // microphone stops and the call screen does not stay open.
    leaveVoice(false);
    toast('A moderator removed you from the call.', 'error');
    return;
  }
  store.set((state) => ({
    voiceRooms: {
      ...state.voiceRooms,
      [channelId]: (state.voiceRooms[channelId] ?? []).filter((p) => p.userId !== userId),
    },
  }));
  if (mine.voice.channelId === channelId) playSound('leave');
  onRemoteLeft(userId);
}

export function handleVoiceState(payload: Record<string, unknown>) {
  const channelId = String(payload.channelId);
  const userId = String(payload.userId);
  store.set((state) => ({
    voiceRooms: {
      ...state.voiceRooms,
      [channelId]: (state.voiceRooms[channelId] ?? []).map((p) =>
        p.userId === userId
          ? {
              ...p,
              muted: typeof payload.muted === 'boolean' ? payload.muted : p.muted,
              deafened: typeof payload.deafened === 'boolean' ? payload.deafened : p.deafened,
            }
          : p,
      ),
    },
  }));
}

export function handleVoiceJoined(payload: Record<string, unknown>) {
  const peers = (payload.peers as string[]) ?? [];
  onServerJoined(peers);
  playSound('join');
}

export function handleVoiceError(payload: Record<string, unknown>) {
  leaveVoice(false);
  toast(String(payload.message ?? 'Voice failed.'), 'error');
}

export function handleRtc(payload: Record<string, unknown>) {
  handleSignal(String(payload.from), payload.data as never);
}
