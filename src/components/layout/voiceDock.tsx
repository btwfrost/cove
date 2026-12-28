import { useEffect, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Hand, Headphones, Mic, MicOff, MonitorUp, PhoneOff, Video, VideoOff, VolumeX } from 'lucide-react';
import { channelById, guildById, useApp } from '../../lib/store';
import {
  cameraFeeds,
  cameraMirror,
  camerasVersion,
  isCameraOn,
  isScreenSharing,
  screenShares,
  screensVersion,
  selfLevelValue,
  holdToTalkEnabled,
  setDeafened,
  setMuted,
  setPushToTalk,
  setStageHand,
  startCamera,
  startScreenShare,
  stopCamera,
  stopScreenShare,
  subscribeCameras,
  subscribeScreens,
  subscribeSelfLevel,
} from '../../lib/voice';
import { leaveVoice } from '../../lib/socket';
import { toast } from '../../lib/store';
import { SpeakingMic } from '../chat/voiceStage';
import { IconButton } from './iconButton';
import { CameraMenu } from '../cameraMenu';
import { SoundboardButton } from '../chat/soundboard';
import { VideoSurface } from '../videoSurface';
import { ScreenCard } from '../screenCard';
import { CallQualityDot } from '../callQuality';
import { VoiceMixer } from '../voiceMixer';
import { LiveEq } from '../liveEq';

/** An empty room is closed after this long, so a call cannot sit open all day. */
const ALONE_LIMIT_MS = 60 * 60 * 1000;

/* --------------------------------------------------------------- voice */

export function VoiceDock() {
  const voice = useApp((state) => state.voice);
  useSyncExternalStore(subscribeScreens, screensVersion, () => 0);
  useSyncExternalStore(subscribeCameras, camerasVersion, () => 0);
  // The owner's own microphone level, so the bar moves while they talk.
  const level = useSyncExternalStore(subscribeSelfLevel, selfLevelValue, () => 0);
  const silent = voice.muted || voice.deafened;
  const ping = useApp((state) => state.ping);
  const me = useApp((state) => state.user);
  const room = useApp((state) =>
    state.voice.channelId ? state.voiceRooms[state.voice.channelId] ?? [] : [],
  );
  const channel = useApp((state) =>
    state.voice.channelId ? channelById(state, state.voice.channelId)?.channel ?? null : null,
  );
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const mixerPeople = room
    .filter((person) => person.userId !== me?.id)
    .map((person) => ({
      id: person.userId,
      name: guild?.members.find((member) => member.id === person.userId)?.displayName ?? 'Someone',
    }));
  const speakingNow = Boolean(me?.id && voice.speaking[me.id] && !voice.muted && !voice.deafened);
  const stage = channel?.type === 'stage';
  const ownSeat = room.find((person) => person.userId === me?.id);
  const stageListener = stage && ownSeat?.stageRole !== 'speaker';
  const handRaised = Boolean(ownSeat?.handRaised);

  // Wait a full hour with nobody else in the call, then close it for the user.
  const aloneSince = useRef<number | null>(null);
  const others = room.filter((person) => person.userId !== me?.id).length;
  const inCall = Boolean(voice.channelId);
  useEffect(() => {
    if (!inCall) {
      aloneSince.current = null;
      return;
    }
    if (others > 0) {
      aloneSince.current = null;
      return;
    }
    if (aloneSince.current === null) aloneSince.current = Date.now();
    const timer = window.setInterval(() => {
      if (aloneSince.current !== null && Date.now() - aloneSince.current >= ALONE_LIMIT_MS) {
        aloneSince.current = null;
        leaveVoice();
        toast('You left the call after an hour alone.', 'info');
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [inCall, others]);

  if (!voice.channelId && !voice.connecting) return null;
  // A direct call has its own card in the conversation, and a global card when
  // the conversation is elsewhere. This dock is for server voice rooms.
  if (voice.channelId?.startsWith('dm:')) return null;
  // A hangout call has its own bar in the hangout, so the server dock stays out
  // of the way and there is never a second leave button.
  if (voice.channelId?.startsWith('hangout:')) return null;

  return (
    <div data-voice-dock className="relative mx-2 mb-2 overflow-hidden rounded-xl border border-white/10 bg-[#111318]/90 p-2.5 shadow-[0_18px_40px_-26px_rgba(0,0,0,0.95)] backdrop-blur">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_0%_0%,rgba(88,101,242,0.22),transparent_48%),radial-gradient(circle_at_100%_100%,rgba(16,185,129,0.16),transparent_52%)]"
      />
      <div className="relative flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-tide-100">
            {!voice.connecting && channel ? (
              <LiveEq
                active={!silent && level > 0.02}
                bars={3}
                tone={silent ? 'bg-slate-500' : 'bg-emerald-300'}
              />
            ) : null}
            <span className="truncate">
              {voice.connecting
                ? 'Connecting…'
                : channel
                  ? `${channel.type === 'stage' ? 'Stage' : 'Voice'} · ${channel.name}`
                  : voice.channelId?.startsWith('dm:')
                    ? 'Voice call'
                    : 'Voice'}
            </span>
          </p>
          <p className="mt-0.5 flex min-w-0 items-center gap-1.5 whitespace-nowrap text-[10px] text-slate-400">
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                voice.connecting ? 'bg-amber-400' : 'bg-tide-400'
              }`}
            />
            {voice.connecting ? (
              'Opening microphone'
            ) : (
              <>
                <CallQualityDot />
                <span className="truncate" title="Round trip to the Cove server">
                  {ping ?? '—'} ms
                </span>
                {voice.sfu === 'connected' ? (
                  <span
                    className="rounded bg-tide-500/20 px-1 text-[9px] font-semibold uppercase tracking-wide text-tide-200"
                    title="Call audio goes through the server SFU"
                  >
                    SFU
                  </span>
                ) : null}
              </>
            )}
          </p>
        </div>
        <IconButton onClick={() => leaveVoice()} title="Disconnect" danger>
          <PhoneOff size={15} />
        </IconButton>
      </div>
      <div
        className="relative mt-2 flex w-fit max-w-full flex-wrap items-center gap-0.5 rounded-xl border border-white/[0.07] bg-black/25 p-1"
        role="group"
        aria-label="Voice controls"
      >
        {stageListener ? (
          <IconButton
            active={handRaised}
            onClick={() => setStageHand(!handRaised)}
            title={handRaised ? 'Lower hand' : 'Raise hand'}
          >
            <Hand size={15} />
          </IconButton>
        ) : (
          <span
            className={
              speakingNow ? 'rounded-lg ring-2 ring-tide-400/70 ring-offset-2 ring-offset-ink-850' : ''
            }
          >
            <IconButton
              active={voice.muted || voice.deafened || speakingNow}
              onClick={() => {
                if (!holdToTalkEnabled()) setMuted(!voice.muted);
              }}
              onPointerDown={(event) => {
                if (!holdToTalkEnabled() || voice.deafened) return;
                event.preventDefault();
                event.currentTarget.setPointerCapture?.(event.pointerId);
                setPushToTalk(true);
              }}
              onPointerUp={() => setPushToTalk(false)}
              onPointerLeave={() => setPushToTalk(false)}
              title={voice.muted ? 'Unmute' : speakingNow ? 'Talking' : 'Mute'}
            >
              {voice.muted || voice.deafened ? (
                <MicOff size={15} />
              ) : speakingNow ? (
                <span className="inline-flex animate-pulse">
                  <SpeakingMic size={15} />
                </span>
              ) : (
                <Mic size={15} />
              )}
            </IconButton>
          </span>
        )}
        <IconButton
          active={voice.deafened}
          onClick={() => setDeafened(!voice.deafened)}
          title={voice.deafened ? 'Undeafen' : 'Deafen'}
        >
          {voice.deafened ? <VolumeX size={15} /> : <Headphones size={15} />}
        </IconButton>
        {!stage && voice.channelId ? (
          <IconButton
            active={isCameraOn()}
            onClick={() => {
              if (isCameraOn()) void stopCamera();
              else void startCamera();
            }}
            title={isCameraOn() ? 'Turn the camera off' : 'Turn the camera on'}
          >
            {isCameraOn() ? <VideoOff size={15} /> : <Video size={15} />}
          </IconButton>
        ) : null}
        {!stage && voice.channelId ? <CameraMenu /> : null}
        {!stage && voice.channelId ? <SoundboardButton channelId={voice.channelId} compact /> : null}
        {!stage && voice.channelId ? (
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
      </div>
      <VoiceMixer people={mixerPeople} />
      <div
        className="relative mt-2 h-1.5 overflow-hidden rounded-full bg-white/[0.07]"
        role="meter"
        aria-label="Your microphone level"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(level * 100)}
      >
        <div
          className={`h-full rounded-full transition-[width] duration-75 ${
            silent
              ? 'bg-slate-600'
              : 'bg-gradient-to-r from-tide-400 via-emerald-400 to-teal-300 shadow-[0_0_10px_rgba(52,211,153,0.55)]'
          }`}
          style={{ width: `${Math.round((silent ? 0 : level) * 100)}%` }}
        />
      </div>
    </div>
  );
}

/** The small picture window that shows every shared screen. */
function ScreenShareLayerContent() {
  const shares = screenShares();
  const feeds = cameraFeeds();
  const me = useApp((state) => state.user);
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const voice = useApp((state) => state.voice);
  const view = useApp((state) => state.view);
  const activeChannelId = useApp((state) => state.activeChannelId);

  if (shares.length === 0 && feeds.length === 0) return null;
  // The room stage already shows every camera and every screen. A floating
  // copy on top hid the call controls, and showed the same camera twice.
  if (view === 'guild' && activeChannelId === voice.channelId) return null;
  // A DM already shows the picture in its own thread card. Two copies of the
  // same screen, one labelled "Someone", looked like a glitch. A hangout shows
  // its own call bar and has no share button yet.
  if (voice.channelId?.startsWith('dm:')) return null;
  if (voice.channelId?.startsWith('hangout:')) return null;

  function nameOf(userId: string) {
    const member = guild?.members.find((one) => one.id === userId);
    return member?.displayName ?? (me?.id === userId ? me.displayName : 'Someone');
  }

  return (
    <div className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] right-4 z-30 flex max-h-[70vh] w-[min(420px,80vw)] flex-col gap-2 overflow-y-auto md:bottom-4">
      {feeds.map((feed) => (
        <div
          key={`camera-${feed.userId}`}
          className="overflow-hidden rounded-lg border border-ink-600 bg-ink-950 shadow-panel"
        >
          <div className="flex items-center gap-1.5 px-2 py-1.5 text-[11px] text-slate-300">
            <Video size={12} className="text-tide-300" />
            <span className="truncate">{nameOf(feed.userId)}</span>
            {feed.local ? <span className="text-slate-500">· your camera</span> : null}
          </div>
          <VideoSurface
            stream={feed.stream}
            muted
            mirror={feed.local && cameraMirror()}
            className="max-h-[46vh] w-full"
          />
        </div>
      ))}
      {shares.map((share) => (
        <ScreenCard
          key={share.userId}
          stream={share.stream}
          title={`${nameOf(share.userId)}${share.local ? ' · your screen' : ''}`}
          local={share.local}
          maxHeight="max-h-[46vh]"
          className="rounded-lg border border-ink-600 bg-ink-950 shadow-panel"
        />
      ))}
    </div>
  );
}

/**
 * One picture window for every camera and screen in a server call. Rendered
 * once at the app root: the sidebar dock exists twice on a page (desktop and
 * phone layouts), and a copy of this layer in each made two windows, one cut
 * off by the sidebar. A portal puts it on the page itself.
 */
export function VoicePictures() {
  return createPortal(<ScreenShareLayerContent />, document.body);
}
