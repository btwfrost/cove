// Voice room and WebRTC signalling events.
import { playSound, playSoundboardSound } from '../../sounds';
import { store, toast } from '../../store';
import type { VoicePeer } from '../../types';
import {
  applyStageRole,
  handleSignal,
  leaveVoice,
  onRemoteJoined,
  onRemoteLeft,
  onServerJoined,
  setCallDialing,
} from '../../voice';
import { startSfuForCurrentRoom } from '../../voice/sfu';

export function handleVoiceJoin(payload: Record<string, unknown>) {
  const channelId = String(payload.channelId);
  const userId = String(payload.userId);
  const muted = Boolean(payload.muted);
  const deafened = Boolean(payload.deafened);
  const stageRole =
    payload.stageRole === 'speaker' || payload.stageRole === 'listener' ? payload.stageRole : null;
  const handRaised = Boolean(payload.handRaised);
  const handRaisedAt =
    typeof payload.handRaisedAt === 'number' ? payload.handRaisedAt : null;
  store.set((state) => {
    const room = (state.voiceRooms[channelId] ?? []).filter((p) => p.userId !== userId);
    return {
      voiceRooms: {
        ...state.voiceRooms,
        [channelId]: [
          ...room,
          { userId, muted, deafened, stageRole, handRaised, handRaisedAt },
        ],
      },
    };
  });
  const mine = store.get();
  if (mine.voice.dialingDmId && channelId === `dm:${mine.voice.dialingDmId}` && mine.user?.id !== userId) {
    // Someone else joined the call we are waiting on: it is answered.
    setCallDialing(null);
  }
  if (mine.voice.channelId === channelId) {
    onRemoteJoined(userId);
    if (mine.user?.id !== userId) playSound('join');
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

export function handleVoiceSoundboard(payload: Record<string, unknown>) {
  const mine = store.get();
  const channelId = String(payload.channelId ?? '');
  if (!channelId || mine.voice.channelId !== channelId) return;
  const sound = payload.sound as { name?: unknown; url?: unknown } | undefined;
  const url = typeof sound?.url === 'string' ? sound.url : '';
  if (!url) return;
  const who = String(payload.userName ?? 'Someone');
  const name = String(sound?.name ?? 'a sound');
  toast(`${who} played ${name}.`, 'info');
  if (!mine.voice.deafened) playSoundboardSound(url);
}

export function handleVoiceSoundboardError(payload: Record<string, unknown>) {
  toast(String(payload.message ?? 'That sound could not play.'), 'error');
}

export function handleVoiceJoined(payload: Record<string, unknown>) {
  const peers = (payload.peers as string[]) ?? [];
  const seats = Array.isArray(payload.seats) ? (payload.seats as VoicePeer[]) : undefined;
  const stageRole =
    payload.stageRole === 'speaker' || payload.stageRole === 'listener'
      ? payload.stageRole
      : null;
  onServerJoined(peers, seats, stageRole);
  if (stageRole === 'speaker') applyStageRole('speaker');
  playSound('join');
  // Server voice and stage rooms try the SFU; DM and hangout rooms try it only
  // when the server enables SFU_DM=1 and fall back to mesh otherwise.
  void startSfuForCurrentRoom();
}

/** A stage moderator moved someone, or a listener raised or lowered a hand. */
export function handleVoiceStage(payload: Record<string, unknown>) {
  const channelId = String(payload.channelId ?? '');
  const userId = String(payload.userId ?? '');
  if (!channelId || !userId) return;
  const mine = store.get();
  store.set((state) => ({
    voiceRooms: {
      ...state.voiceRooms,
      [channelId]: (state.voiceRooms[channelId] ?? []).map((entry) =>
        entry.userId === userId
          ? {
              ...entry,
              ...(payload.stageRole === 'speaker' || payload.stageRole === 'listener'
                ? { stageRole: payload.stageRole }
                : {}),
              ...(typeof payload.handRaised === 'boolean'
                ? { handRaised: payload.handRaised }
                : {}),
              ...('handRaisedAt' in payload
                ? {
                    handRaisedAt:
                      typeof payload.handRaisedAt === 'number' ? payload.handRaisedAt : null,
                  }
                : {}),
              ...(typeof payload.muted === 'boolean' ? { muted: payload.muted } : {}),
            }
          : entry,
      ),
    },
  }));
  const role =
    payload.stageRole === 'speaker' || payload.stageRole === 'listener'
      ? payload.stageRole
      : null;
  if (role && userId === mine.user?.id && mine.voice.channelId === channelId) {
    applyStageRole(role);
  }
}

export function handleVoiceStageError(payload: Record<string, unknown>) {
  toast(String(payload.message ?? 'That stage action failed.'), 'error');
}

export function handleVoiceError(payload: Record<string, unknown>) {
  leaveVoice(false);
  toast(String(payload.message ?? 'Voice failed.'), 'error');
}

export function handleRtc(payload: Record<string, unknown>) {
  handleSignal(String(payload.from), payload.data as never);
}
