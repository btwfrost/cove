import { useState, useSyncExternalStore } from 'react';
import {
  Hand,
  Headphones,
  Mic,
  MicOff,
  PhoneOff,
  Radio,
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
  setStageHand,
  stageSpeakAction,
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
import { SoundboardButton } from './soundboard';
import { VideoSurface } from '../videoSurface';
import { ScreenCard } from '../screenCard';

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
  stage = false,
}: {
  channelId: string;
  name: string;
  topic: string;
  stage?: boolean;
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
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const myMember = guild?.members.find((member) => member.id === own?.id);
  const canModerate =
    guild?.role === 'owner' ||
    guild?.role === 'admin' ||
    Boolean(myMember?.permissions?.includes('manageChannels'));
  const ownOccupant = occupants.find((entry) => entry.userId === own?.id);
  const ownStageRole: 'speaker' | 'listener' =
    ownOccupant?.stageRole === 'speaker' ? 'speaker' : 'listener';
  const handRaised = Boolean(ownOccupant?.handRaised);
  const speakers = stage ? people.filter((entry) => entry.occupant.stageRole === 'speaker') : people;
  const audience = stage ? people.filter((entry) => entry.occupant.stageRole !== 'speaker') : [];
  // Raised hands form a first-come, first-served speaker queue.
  const queue = audience
    .filter((entry) => entry.occupant.handRaised)
    .sort((a, b) => {
      const left = Number.isFinite(a.occupant.handRaisedAt)
        ? Number(a.occupant.handRaisedAt)
        : Number.MAX_SAFE_INTEGER;
      const right = Number.isFinite(b.occupant.handRaisedAt)
        ? Number(b.occupant.handRaisedAt)
        : Number.MAX_SAFE_INTEGER;
      return left - right || a.occupant.userId.localeCompare(b.occupant.userId);
    });
  const queuePosition = new Map(queue.map((entry, index) => [entry.occupant.userId, index + 1]));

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
      <div className="w-full max-w-2xl rounded-lg border border-ink-900 bg-ink-850 p-6 sm:p-8">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-tide-500/15 text-tide-300">
            {stage ? <Radio size={22} /> : <Volume2 size={22} />}
          </div>
          <div className="min-w-0">
            <h2 className="truncate text-[20px] font-bold text-white">{name}</h2>
            <p className="text-[13px] text-ink-400">
              {topic ||
                (stage
                  ? 'Stage · speakers talk, everyone else listens'
                  : 'Peer voice · up to 8 people · no per-minute cost')}
            </p>
          </div>
        </div>

        <div className="mt-6 min-h-[150px] rounded-lg border border-ink-900 bg-ink-900/40 p-4">
          {stage ? (
            <div className="space-y-4">
              <div>
                <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
                  Speakers
                </p>
                {speakers.length === 0 ? (
                  <p className="text-sm text-ink-400">
                    No speaker yet. The first person to join speaks.
                  </p>
                ) : (
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                    {speakers.map(({ occupant, member }) => (
                      <div
                        key={occupant.userId}
                        className={`flex flex-col items-center gap-2 rounded-lg border p-3 transition ${
                          voice.speaking[occupant.userId]
                            ? 'border-tide-400/60 bg-tide-500/[0.12]'
                            : 'border-ink-700/60 bg-ink-800/60'
                        }`}
                      >
                        <Avatar
                          name={member!.displayName}
                          color={member!.avatarColor}
                          size={48}
                          src={member!.avatarUrl}
                          speaking={Boolean(voice.speaking[occupant.userId])}
                        />
                        <span className="max-w-full truncate text-[13px] font-medium text-[#dbdee1]">
                          {member!.displayName}
                          {occupant.userId === own?.id ? ' (you)' : ''}
                        </span>
                        <span className="flex items-center gap-1 text-[11px] text-ink-400">
                          {occupant.muted ? (
                            <>
                              <MicOff size={11} /> muted
                            </>
                          ) : voice.speaking[occupant.userId] ? (
                            'speaking'
                          ) : (
                            'speaker'
                          )}
                        </span>
                        {canModerate && connected && occupant.userId !== own?.id ? (
                          <button
                            type="button"
                            onClick={() => stageSpeakAction(channelId, 'audience', occupant.userId)}
                            className="rounded bg-ink-700 px-2 py-0.5 text-[11px] font-medium text-[#dbdee1] transition hover:bg-ink-650"
                          >
                            Move to audience
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {queue.length > 0 ? (
                <div aria-label="Speaker queue">
                  <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.02em] text-amber-300">
                    Speaker queue · {queue.length}
                  </p>
                  <ol className="space-y-1">
                    {queue.map(({ occupant, member }, index) => (
                      <li
                        key={occupant.userId}
                        className="flex items-center gap-2 rounded-md border border-amber-400/20 bg-amber-400/[0.06] px-2.5 py-1.5"
                      >
                        <span className="w-5 shrink-0 text-right text-[12px] font-semibold text-amber-300">
                          #{index + 1}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[13px] text-[#dbdee1]">
                          {member!.displayName}
                          {occupant.userId === own?.id ? ' (you)' : ''}
                        </span>
                        {canModerate && connected ? (
                          <button
                            type="button"
                            onClick={() => stageSpeakAction(channelId, 'invite', occupant.userId)}
                            className="shrink-0 rounded bg-tide-500/20 px-2 py-0.5 text-[11px] font-semibold text-tide-200 transition hover:bg-tide-500/30"
                          >
                            Invite to speak
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}
              <div>
                <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
                  Audience · {audience.length}
                </p>
                {audience.length === 0 ? (
                  <p className="text-sm text-ink-500">No one is in the audience.</p>
                ) : (
                  <ul className="space-y-1">
                    {audience.map(({ occupant, member }) => (
                      <li
                        key={occupant.userId}
                        className="flex items-center gap-2 rounded-md bg-ink-800/60 px-2.5 py-1.5"
                      >
                        <Avatar
                          name={member!.displayName}
                          color={member!.avatarColor}
                          size={28}
                          src={member!.avatarUrl}
                          speaking={Boolean(voice.speaking[occupant.userId])}
                        />
                        <span className="min-w-0 flex-1 truncate text-[13px] text-[#dbdee1]">
                          {member!.displayName}
                          {occupant.userId === own?.id ? ' (you)' : ''}
                        </span>
                        {occupant.handRaised ? (
                          <span className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-amber-300">
                            <Hand size={12} /> Hand raised
                            {queuePosition.get(occupant.userId)
                              ? `  - #${queuePosition.get(occupant.userId)}`
                              : ''}
                          </span>
                        ) : null}
                        {canModerate && connected && occupant.userId !== own?.id ? (
                          <button
                            type="button"
                            onClick={() => stageSpeakAction(channelId, 'invite', occupant.userId)}
                            className="shrink-0 rounded bg-tide-500/20 px-2 py-0.5 text-[11px] font-semibold text-tide-200 transition hover:bg-tide-500/30"
                          >
                            Invite to speak
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : people.length === 0 ? (
            <div className="flex h-[120px] flex-col items-center justify-center gap-2 text-center">
              <Volume2 size={22} className="text-ink-500" />
              <p className="text-sm text-ink-400">
                The room is quiet. Be the first to drop in.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {people.map(({ occupant, member }) => (
                <div
                  key={occupant.userId}
                  className={`flex flex-col items-center gap-2 rounded-lg border p-3 transition ${
                    voice.speaking[occupant.userId]
                      ? 'border-tide-400/60 bg-tide-500/[0.12]'
                      : 'border-ink-700/60 bg-ink-800/60'
                  }`}
                >
                  <Avatar
                    name={member!.displayName}
                    color={member!.avatarColor}
                    size={48}
                    src={member!.avatarUrl}
                    speaking={Boolean(voice.speaking[occupant.userId])}
                  />
                  <span className="max-w-full truncate text-[13px] font-medium text-[#dbdee1]">
                    {member!.displayName}
                    {occupant.userId === own?.id ? ' (you)' : ''}
                  </span>
                  <span className="flex items-center gap-1 text-[11px] text-ink-400">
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
              {!stage || ownStageRole === 'speaker' ? (
                <button
                  type="button"
                  onClick={() => setMuted(!voice.muted)}
                  className={`flex items-center gap-2 rounded-lg px-4 py-2 text-[14px] font-semibold transition ${
                    voice.muted || voice.deafened
                      ? 'bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                      : speakingNow
                        ? 'bg-tide-500/25 text-tide-100 ring-2 ring-tide-400/70'
                        : 'bg-ink-700 text-[#dbdee1] hover:bg-ink-650'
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
              ) : (
                <button
                  type="button"
                  onClick={() => setStageHand(!handRaised)}
                  className={`flex items-center gap-2 rounded-lg px-4 py-2 text-[14px] font-semibold transition ${
                    handRaised
                      ? 'bg-amber-400/20 text-amber-200 hover:bg-amber-400/30'
                      : 'bg-ink-700 text-[#dbdee1] hover:bg-ink-650'
                  }`}
                >
                  <Hand size={16} />
                  {handRaised ? 'Lower hand' : 'Raise hand'}
                </button>
              )}
              <button
                type="button"
                onClick={() => setDeafened(!voice.deafened)}
                className={`flex items-center gap-2 rounded-lg px-4 py-2 text-[14px] font-semibold transition ${
                  voice.deafened
                    ? 'bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                    : 'bg-ink-700 text-[#dbdee1] hover:bg-ink-650'
                }`}
              >
                {voice.deafened ? <VolumeX size={16} /> : <Headphones size={16} />}
                {voice.deafened ? 'Undeafen' : 'Deafen'}
              </button>
              {!stage ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      if (camera) void stopCamera();
                      else void startCamera();
                    }}
                    className={`flex items-center gap-2 rounded-lg px-4 py-2 text-[14px] font-semibold transition ${
                      camera
                        ? 'bg-tide-500/25 text-tide-100 ring-2 ring-tide-400/70'
                        : 'bg-ink-700 text-[#dbdee1] hover:bg-ink-650'
                    }`}
                  >
                    {camera ? <VideoOff size={16} /> : <Video size={16} />}
                    {camera ? 'Stop camera' : 'Camera'}
                  </button>
                  <CameraMenu />
                </>
              ) : null}
              <SoundboardButton channelId={channelId} />
              <button
                type="button"
                onClick={() => leaveVoice()}
                className="flex items-center gap-2 rounded-lg bg-[#da373c] px-4 py-2 text-[14px] font-semibold text-white transition hover:bg-[#a12828]"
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
              className="flex items-center gap-2 rounded-lg bg-tide-400 px-5 py-2 text-[14px] font-semibold text-white transition hover:bg-tide-500 disabled:opacity-60"
            >
              {busy || connecting ? 'Opening mic…' : stage ? 'Join stage' : 'Join voice'}
            </button>
          )}
        </div>

        {voice.error ? (
          <p className="mt-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-center text-xs text-rose-200">
            {voice.error}
          </p>
        ) : null}

        {health.failed ? (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-center text-xs text-amber-100"
          >
            <p>{health.reason ?? 'The call could not connect.'}</p>
            <button
              type="button"
              disabled={health.retrying}
              onClick={() => void retryVoice()}
              className="mt-2 rounded bg-amber-300 px-2.5 py-1 text-xs font-semibold text-[#111214] transition hover:bg-amber-200 disabled:opacity-60"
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
                className="overflow-hidden rounded-lg border border-ink-900 bg-black"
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
              <ScreenCard
                key={`screen-${share.userId}`}
                stream={share.stream}
                title={`${label} · shared screen`}
                local={share.local}
                controls
                maxHeight="max-h-[46vh]"
                className="rounded-lg border border-ink-900 bg-black"
              />
            );
          })}
        </div>
      ) : null}

      <p className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-[11px] text-ink-500">
        <StatusDot status="online" ring={false} size={6} />
        {health.relay === 'on' ? (
          <span className="text-ink-400">Relay: on.</span>
        ) : health.relay === 'off' ? (
          <span className="text-ink-400">Relay: not configured.</span>
        ) : null}
        <span>Voice and camera go straight between browsers. Nothing is recorded.</span>
      </p>
    </div>
  );
}
