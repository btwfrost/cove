import { useSyncExternalStore } from 'react';
import { Headphones, Mic, MicOff, MonitorUp, PhoneOff, VolumeX } from 'lucide-react';
import { channelById, guildById, useApp } from '../../lib/store';
import {
  isScreenSharing,
  screenShares,
  screensVersion,
  selfLevelValue,
  setDeafened,
  setMuted,
  startScreenShare,
  stopScreenShare,
  subscribeScreens,
  subscribeSelfLevel,
} from '../../lib/voice';
import { leaveVoice } from '../../lib/socket';
import { IconButton } from './iconButton';

/* --------------------------------------------------------------- voice */

export function VoiceDock() {
  const voice = useApp((state) => state.voice);
  useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  // The owner's own microphone level, so the bar moves while they talk.
  const level = useSyncExternalStore(subscribeSelfLevel, selfLevelValue, () => 0);
  const silent = voice.muted || voice.deafened;
  const ping = useApp((state) => state.ping);
  const channel = useApp((state) =>
    state.voice.channelId ? channelById(state, state.voice.channelId)?.channel ?? null : null,
  );
  if (!voice.channelId && !voice.connecting) return null;

  return (
    <div className="mx-2 mb-2 rounded-xl border border-tide-500/25 bg-tide-500/[0.07] p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-xs font-semibold text-tide-200">
            {voice.connecting
              ? 'Connecting…'
              : channel
                ? `Voice · ${channel.name}`
                : voice.channelId?.startsWith('dm:')
                  ? 'Voice call'
                  : 'Voice'}
          </p>
          <p className="flex items-center gap-1.5 text-[10px] text-slate-400">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                voice.connecting ? 'bg-amber-400' : 'bg-tide-400'
              }`}
            />
            {voice.connecting ? 'Opening microphone' : `${ping ?? '—'} ms`}
          </p>
        </div>
        <div className="flex items-center gap-1">
          <IconButton
            active={voice.muted || voice.deafened}
            onClick={() => setMuted(!voice.muted)}
            title={voice.muted ? 'Unmute' : 'Mute'}
          >
            {voice.muted || voice.deafened ? <MicOff size={15} /> : <Mic size={15} />}
          </IconButton>
          <IconButton
            active={voice.deafened}
            onClick={() => setDeafened(!voice.deafened)}
            title={voice.deafened ? 'Undeafen' : 'Deafen'}
          >
            {voice.deafened ? <VolumeX size={15} /> : <Headphones size={15} />}
          </IconButton>
          {voice.channelId ? (
            <IconButton
              active={isScreenSharing()}
              onClick={() => {
                if (isScreenSharing()) void stopScreenShare();
                else void startScreenShare();
              }}
              title={isScreenSharing() ? 'Stop sharing' : 'Share screen'}
            >
              <MonitorUp size={15} />
            </IconButton>
          ) : null}
          <IconButton onClick={() => leaveVoice()} title="Disconnect" danger>
            <PhoneOff size={15} />
          </IconButton>
        </div>
      </div>
      <div
        className="mt-2 h-1 overflow-hidden rounded-full bg-ink-700/70"
        role="meter"
        aria-label="Your microphone level"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(level * 100)}
      >
        <div
          className={`h-full rounded-full transition-[width] duration-75 ${
            silent ? 'bg-ink-600' : 'bg-tide-400'
          }`}
          style={{ width: `${Math.round((silent ? 0 : level) * 100)}%` }}
        />
      </div>
      <ScreenShareLayer />
    </div>
  );
}

/** The small picture window that shows every shared screen. */
function ScreenShareLayer() {
  const shares = screenShares();
  const me = useApp((state) => state.user);
  const guild = useApp((state) => guildById(state, state.activeGuildId));

  if (shares.length === 0) return null;

  function nameOf(userId: string) {
    const member = guild?.members.find((one) => one.id === userId);
    return member?.displayName ?? (me?.id === userId ? me.displayName : 'Someone');
  }

  return (
    <div className="fixed bottom-4 right-4 z-30 flex max-h-[70vh] w-[min(420px,80vw)] flex-col gap-2 overflow-y-auto">
      {shares.map((share) => (
        <div
          key={share.userId}
          className="overflow-hidden rounded-xl border border-ink-600 bg-ink-950 shadow-panel"
        >
          <div className="flex items-center gap-1.5 px-2 py-1.5 text-[11px] text-slate-300">
            <MonitorUp size={12} className="text-tide-300" />
            <span className="truncate">{nameOf(share.userId)}</span>
            {share.local ? <span className="text-slate-500">· your screen</span> : null}
          </div>
          <ScreenVideo stream={share.stream} muted={share.local} />
        </div>
      ))}
    </div>
  );
}

function ScreenVideo({ stream, muted }: { stream: MediaStream; muted: boolean }) {
  return (
    <video
      autoPlay
      playsInline
      muted={muted}
      className="max-h-[46vh] w-full bg-ink-950 object-contain"
      ref={(element) => {
        if (!element) return;
        if (element.srcObject !== stream) element.srcObject = stream;
        void element.play().catch(() => undefined);
      }}
    />
  );
}
