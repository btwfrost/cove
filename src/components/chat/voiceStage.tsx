import { useState, useSyncExternalStore } from 'react';
import {
  Headphones,
  Mic,
  MicOff,
  MonitorUp,
  PhoneOff,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { guildById, useApp } from '../../lib/store';
import { joinVoice, leaveVoice } from '../../lib/socket';
import {
  cameraFeeds,
  cameraMirror,
  camerasVersion,
  isCameraOn,
  retryVoice,
  screenShares,
  screensVersion,
  setDeafened,
  setMuted,
  startCamera,
  stopCamera,
  subscribeCameras,
  subscribeScreens,
  subscribeVoiceHealth,
  voiceHealthSnapshot,
} from '../../lib/voice';
import type { GuildMember } from '../../lib/types';
import { Avatar, StatusDot } from '../ui';
import { CameraMenu } from '../cameraMenu';
import { VideoSurface } from '../videoSurface';

const NO_MEMBERS: GuildMember[] = [];
const NO_OCCUPANTS: { userId: string; muted: boolean; deafened: boolean }[] = [];

/** A microphone with three bars that move while the person talks. */
export function SpeakingMic({ size = 16 }: { size?: number }) {
  return (
    <span className="inline-flex items-center" aria-hidden="true">
      <Mic size={size} />
      <span className="ml-1 flex items-end gap-[2px] text-tide-300">
        {[0, 1, 2].map((index) => (
          <span
            key={index}
            className="w-[2px] animate-pulse rounded-full bg-current"
            style={{
              height: `${5 + index * 3}px`,
              animationDelay: `${index * 130}ms`,
              animationDuration: '650ms',
            }}
          />
        ))}
      </span>
    </span>
  );
}

export function VoiceStage({
  channelId,
  name,
  topic,
}: {
  channelId: string;
  name: string;
  topic: string;
}) {
  const occupants = useApp((state) => state.voiceRooms[channelId] ?? NO_OCCUPANTS);
  const members = useApp((state) => guildById(state, state.activeGuildId)?.members ?? NO_MEMBERS);
  const connected = useApp((state) => state.voice.channelId === channelId);
  const connecting = useApp((state) => state.voice.connecting);
  const voice = useApp((state) => state.voice);
  const own = useApp((state) => state.user);
  const [busy, setBusy] = useState(false);
  const health = useSyncExternalStore(subscribeVoiceHealth, voiceHealthSnapshot);
  useSyncExternalStore(subscribeCameras, camerasVersion, () => 0);
  useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  const feeds = cameraFeeds();
  const shares = screenShares();
  const camera = isCameraOn();
  // The talker's own ring, so the button shows the microphone is live.
  const speakingNow = Boolean(own?.id && voice.speaking[own.id]);

  const people = occupants
    .map((occupant) => ({
      occupant,
      member: members.find((entry) => entry.id === occupant.userId) ?? null,
    }))
    .filter((entry) => entry.member !== null);

  async function toggle() {
    if (busy) return;
    if (connected) {
      leaveVoice();
      return;
    }
    setBusy(true);
    await joinVoice(channelId);
    setBusy(false);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-6 overflow-y-auto px-5 py-8">
      <div className="w-full max-w-2xl rounded-3xl border border-ink-700 bg-ink-850/80 p-6 sm:p-8">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-tide-500/10 text-tide-300">
            <Volume2 size={22} />
          </div>
          <div className="min-w-0">
            <h2 className="truncate font-display text-xl font-semibold text-white">{name}</h2>
            <p className="text-xs text-slate-500">
              {topic || 'Peer voice · up to 8 people · no per-minute cost'}
            </p>
          </div>
        </div>

        <div className="mt-6 min-h-[150px] rounded-2xl border border-ink-700/70 bg-ink-900/50 p-4">
          {people.length === 0 ? (
            <div className="flex h-[120px] flex-col items-center justify-center gap-2 text-center">
              <Volume2 size={22} className="text-slate-600" />
              <p className="text-sm text-slate-500">
                The room is quiet. Be the first to drop in.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {people.map(({ occupant, member }) => (
                <div
                  key={occupant.userId}
                  className={`flex flex-col items-center gap-2 rounded-xl border p-3 transition ${
                    voice.speaking[occupant.userId]
                      ? 'border-tide-500/60 bg-tide-500/[0.06]'
                      : 'border-ink-700/60 bg-ink-800/40'
                  }`}
                >
                  <Avatar
                    name={member!.displayName}
                    color={member!.avatarColor}
                    size={48}
                    src={member!.avatarUrl}
                    speaking={Boolean(voice.speaking[occupant.userId])}
                  />
                  <span className="max-w-full truncate text-xs font-medium text-slate-200">
                    {member!.displayName}
                    {occupant.userId === own?.id ? ' (you)' : ''}
                  </span>
                  <span className="flex items-center gap-1 text-[10px] text-slate-500">
                    {occupant.deafened ? (
                      <>
                        <VolumeX size={11} /> deafened
                      </>
                    ) : occupant.muted ? (
                      <>
                        <MicOff size={11} /> muted
                      </>
                    ) : voice.speaking[occupant.userId] ? (
                      'speaking'
                    ) : (
                      'listening'
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          {connected ? (
            <>
              <button
                type="button"
                onClick={() => setMuted(!voice.muted)}
                className={`flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition ${
                  voice.muted || voice.deafened
                    ? 'bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                    : speakingNow
                      ? 'bg-tide-500/25 text-tide-100 ring-2 ring-tide-400/70'
                      : 'bg-ink-700 text-slate-200 hover:bg-ink-600'
                }`}
              >
                {voice.muted || voice.deafened ? (
                  <MicOff size={16} />
                ) : speakingNow ? (
                  <SpeakingMic size={16} />
                ) : (
                  <Mic size={16} />
                )}
                {voice.muted ? 'Unmute' : speakingNow ? 'Talking' : 'Mute'}
              </button>
              <button
                type="button"
                onClick={() => setDeafened(!voice.deafened)}
                className={`flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition ${
                  voice.deafened
                    ? 'bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                    : 'bg-ink-700 text-slate-200 hover:bg-ink-600'
                }`}
              >
                {voice.deafened ? <VolumeX size={16} /> : <Headphones size={16} />}
                {voice.deafened ? 'Undeafen' : 'Deafen'}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (camera) void stopCamera();
                  else void startCamera();
                }}
                className={`flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition ${
                  camera
                    ? 'bg-tide-500/25 text-tide-100 ring-2 ring-tide-400/70'
                    : 'bg-ink-700 text-slate-200 hover:bg-ink-600'
                }`}
              >
                {camera ? <VideoOff size={16} /> : <Video size={16} />}
                {camera ? 'Stop camera' : 'Camera'}
              </button>
              <CameraMenu />
              <button
                type="button"
                onClick={() => leaveVoice()}
                className="flex items-center gap-2 rounded-xl bg-rose-500/90 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-rose-500"
              >
                <PhoneOff size={16} />
                Leave
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void toggle()}
              disabled={busy || connecting}
              className="flex items-center gap-2 rounded-xl bg-tide-400 px-5 py-2.5 text-sm font-semibold text-ink-900 transition hover:bg-tide-300 disabled:opacity-60"
            >
              {busy || connecting ? 'Opening mic…' : 'Join voice'}
            </button>
          )}
        </div>

        {voice.error ? (
          <p className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-center text-xs text-rose-200">
            {voice.error}
          </p>
        ) : null}

        {health.failed ? (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-center text-xs text-amber-100"
          >
            <p>{health.reason ?? 'The call could not connect.'}</p>
            <button
              type="button"
              disabled={health.retrying}
              onClick={() => void retryVoice()}
              className="mt-2 rounded-full bg-amber-300 px-2.5 py-1 text-xs font-semibold text-ink-900 transition hover:bg-amber-200 disabled:opacity-60"
            >
              {health.retrying ? 'Trying…' : 'Try again'}
            </button>
          </div>
        ) : null}
      </div>

      {feeds.length ? (
        <div className="grid w-full max-w-2xl gap-2 sm:grid-cols-2">
          {feeds.map((feed) => {
            const member = members.find((entry) => entry.id === feed.userId);
            const label =
              member?.displayName ?? (feed.userId === own?.id ? own?.displayName : null) ?? 'Someone';
            return (
              <div
                key={feed.userId}
                className="overflow-hidden rounded-2xl border border-ink-700 bg-black"
              >
                <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] text-slate-400">
                  <Video size={11} className="text-tide-300" />
                  <span className="truncate">{label}</span>
                  {feed.local ? <span className="text-slate-500">· you</span> : null}
                </div>
                {/* Audio comes from the hidden player, so this element stays muted. */}
                <VideoSurface
                  stream={feed.stream}
                  muted
                  mirror={feed.local && cameraMirror()}
                  className="max-h-[260px] w-full"
                />
              </div>
            );
          })}
        </div>
      ) : null}

      {shares.length ? (
        <div className="w-full max-w-2xl space-y-2">
          {shares.map((share) => {
            const member = members.find((entry) => entry.id === share.userId);
            const label =
              member?.displayName ?? (share.userId === own?.id ? own?.displayName : null) ?? 'Someone';
            return (
              <div
                key={`screen-${share.userId}`}
                className="overflow-hidden rounded-2xl border border-ink-700 bg-black"
              >
                <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] text-slate-400">
                  <MonitorUp size={11} className="text-tide-300" />
                  <span className="truncate">{label}</span>
                  <span className="text-slate-500">· shared screen</span>
                </div>
                <video
                  autoPlay
                  playsInline
                  controls
                  muted={share.local}
                  title={`${label}'s shared screen`}
                  className="max-h-[46vh] w-full bg-black object-contain"
                  ref={(element) => {
                    if (!element) return;
                    if (element.srcObject !== share.stream) element.srcObject = share.stream;
                    void element.play().catch(() => undefined);
                  }}
                />
              </div>
            );
          })}
        </div>
      ) : null}

      <p className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-[11px] text-slate-600">
        <StatusDot status="online" ring={false} size={6} />
        {health.relay === 'on' ? (
          <span className="text-slate-500">Relay: on.</span>
        ) : health.relay === 'off' ? (
          <span className="text-slate-500">Relay: not configured.</span>
        ) : null}
        <span>Voice and camera go straight between browsers. Nothing is recorded.</span>
      </p>
    </div>
  );
}
