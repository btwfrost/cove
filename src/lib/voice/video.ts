import { store, toast } from '../store';
import { state } from './state';
import type { CameraFeed, ScreenShare, VideoRole } from './types';

// A person can show a camera and a screen at the same time. Both are video, so
// every track carries its name to the other side. One pair of functions moves
// either picture, which keeps the camera and the screen from becoming two
// pipelines that drift apart.
let screenStream: MediaStream | null = null;
let cameraStream: MediaStream | null = null;
const remoteScreens = new Map<string, MediaStream>();
const remoteCams = new Map<string, MediaStream>();
// The stream that sits on each named line, kept even while its picture is
// stopped. A restart swaps a track onto the same line, and the signal can put
// the window back without waiting for a browser mute event that may not fire.
const remoteLineVideos = new Map<string, Partial<Record<VideoRole, MediaStream>>>();
// A picture is shown only after the other side announces that role. An empty
// sendrecv line can briefly look unmuted with no frames; it must not add a
// black camera tile beside the real pictures.
const remoteAnnounced = new Map<string, Partial<Record<VideoRole, boolean>>>();
// Every peer has three media lines in the same order: audio, the shared
// screen, then the camera. A picture added later is swapped onto its own line,
// so the line count never changes and both tracks fit in the first answer.
const videoLines = new WeakMap<RTCPeerConnection, Record<VideoRole, RTCRtpTransceiver>>();

const screenListeners = new Set<() => void>();
const cameraListeners = new Set<() => void>();
let screenVersion = 0;
let cameraVersion = 0;

function changedScreens() {
  screenVersion += 1;
  for (const listener of screenListeners) listener();
}

function changedCameras() {
  cameraVersion += 1;
  for (const listener of cameraListeners) listener();
}

export function subscribeScreens(listener: () => void) {
  screenListeners.add(listener);
  return () => {
    screenListeners.delete(listener);
  };
}

export function screensVersion() {
  return screenVersion;
}

const stillLive = (stream: MediaStream) =>
  stream.getVideoTracks().some((track) => track.readyState === 'live');

/** Every screen on show in the current call. */
export function screenShares(): ScreenShare[] {
  const list: ScreenShare[] = [];
  const selfId = store.get().user?.id;
  if (screenStream && selfId && stillLive(screenStream)) {
    list.push({ userId: selfId, stream: screenStream, local: true });
  }
  for (const [userId, stream] of remoteScreens) {
    if (userId === selfId) continue;
    // A browser stop, a closed window or a stopped track can leave the old
    // stream in the map. Never draw a dead picture, especially in a DM.
    if (!stillLive(stream)) {
      remoteScreens.delete(userId);
      continue;
    }
    list.push({ userId, stream, local: false });
  }
  return list;
}

export function isScreenSharing() {
  return Boolean(screenStream);
}

export function subscribeCameras(listener: () => void) {
  cameraListeners.add(listener);
  return () => {
    cameraListeners.delete(listener);
  };
}

export function camerasVersion() {
  return cameraVersion;
}

/** Every camera on show in the call. */
export function cameraFeeds(): CameraFeed[] {
  const list: CameraFeed[] = [];
  const selfId = store.get().user?.id;
  if (cameraStream && selfId && stillLive(cameraStream)) {
    list.push({ userId: selfId, stream: cameraStream, local: true });
  }
  for (const [userId, stream] of remoteCams) {
    if (userId === selfId) continue;
    if (!stillLive(stream)) {
      remoteCams.delete(userId);
      continue;
    }
    list.push({ userId, stream, local: false });
  }
  return list;
}

export function isCameraOn() {
  return Boolean(cameraStream);
}

export function localVideo(role: VideoRole) {
  return role === 'camera' ? cameraStream : screenStream;
}

export function videoTrack(stream: MediaStream | null) {
  return stream?.getVideoTracks().find((track) => track.readyState === 'live') ?? null;
}

/** Names a picture before the offer that carries it. */
export function announceVideo(
  remoteId: string,
  role: VideoRole,
  stream: MediaStream | null,
  on: boolean,
) {
  if (!state.channelId) return;
  // A stopped track still exists until the stream is dropped. The caller's on
  // flag is the truth, not the presence of a track.
  const track = on ? stream?.getVideoTracks()[0] : undefined;
  if (!track && on) return;
  if (role === 'camera') {
    state.send({
      type: 'rtc',
      to: remoteId,
      channelId: state.channelId,
      data: { kind: 'camera', on: Boolean(track) },
    });
    return;
  }
  state.send({
    type: 'rtc',
    to: remoteId,
    channelId: state.channelId,
    data: { kind: 'screen', sharing: Boolean(track) },
  });
}

/**
 * Puts one picture on every peer, or takes it away. The name and the track id
 * go first, so the other side can place the track in the right window.
 */
async function changeVideo(role: VideoRole, stream: MediaStream | null, on: boolean) {
  const track = on ? videoTrack(stream) : null;
  if (on && !track) return;
  for (const [remoteId, pc] of state.peers) {
    const line = videoLines.get(pc)?.[role];
    if (line) {
      try {
        await line.sender.replaceTrack(on ? track : null);
        if (on && stream) line.sender.setStreams(stream);
        else line.sender.setStreams();
      } catch {
        /* one peer keeps working without this picture */
      }
    }
    announceVideo(remoteId, role, stream, on);
    // The line already exists, so no answer is needed. The receiver sees the
    // track mute or unmute on the same line.
  }
}

/** Starts sharing. Returns false when the person said no or the browser cannot. */
export async function startScreenShare(): Promise<boolean> {
  if (screenStream) return true;
  if (!state.channelId) {
    toast('Join a voice room before you share your screen.', 'error');
    return false;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    toast('This browser cannot share a screen. Try a desktop browser.', 'error');
    return false;
  }
  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 } },
      audio: false,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    toast(
      name === 'NotAllowedError'
        ? 'Screen sharing was cancelled.'
        : 'Could not start screen sharing. Allow screen capture for Cove and try again.',
      'error',
    );
    return false;
  }
  const track = screenStream.getVideoTracks()[0];
  if (track) {
    // Keep text sharp when the window is resized or the viewer is full screen.
    try {
      track.contentHint = 'detail';
    } catch {
      /* older browsers do not know contentHint */
    }
    track.addEventListener('ended', () => void stopScreenShare());
  }
  changedScreens();
  await changeVideo('screen', screenStream, true);
  return true;
}

export async function stopScreenShare() {
  // Removing a sender does not reliably end the track on the other side, so
  // the name and the missing track go together.
  const stream = screenStream;
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
  screenStream = null;
  changedScreens();
  await changeVideo('screen', stream, false);
}

const CAMERA_DEVICE_KEY = 'cove.camera.device';
const CAMERA_FACING_KEY = 'cove.camera.facing';
const MIRROR_KEY = 'cove.camera.mirror';

function readCameraPref(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function saveCameraPref(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* private mode is fine */
  }
}

let cameraDevice = readCameraPref(CAMERA_DEVICE_KEY);
let cameraFacing: 'user' | 'environment' =
  readCameraPref(CAMERA_FACING_KEY) === 'environment' ? 'environment' : 'user';
let cameraMirrored = readCameraPref(MIRROR_KEY) === 'on';

/** True when the person wants their own camera picture turned around. */
export function cameraMirror(): boolean {
  return cameraMirrored;
}

export function setCameraMirror(on: boolean) {
  cameraMirrored = on;
  saveCameraPref(MIRROR_KEY, on ? 'on' : 'off');
  changedCameras();
}

export function cameraFacingMode(): 'user' | 'environment' {
  return cameraFacing;
}

export function cameraDeviceId(): string {
  return cameraDevice;
}

/** Picks one camera. A running camera restarts on the new device. */
export function setCameraDevice(deviceId: string) {
  cameraDevice = deviceId;
  saveCameraPref(CAMERA_DEVICE_KEY, deviceId);
  if (isCameraOn()) void restartCamera();
}

/** Swaps the front and back camera on a phone. */
export async function flipCamera() {
  cameraDevice = '';
  saveCameraPref(CAMERA_DEVICE_KEY, '');
  cameraFacing = cameraFacing === 'user' ? 'environment' : 'user';
  saveCameraPref(CAMERA_FACING_KEY, cameraFacing);
  if (isCameraOn()) await restartCamera();
}

async function restartCamera() {
  await stopCamera();
  await startCamera();
}

/** Turns the camera on. Returns false when the person said no or the browser cannot. */
export async function startCamera(): Promise<boolean> {
  if (cameraStream) return true;
  if (!state.channelId) {
    toast('Join a voice room before you turn on your camera.', 'error');
    return false;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('This browser cannot open a camera. Try a desktop browser.', 'error');
    return false;
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 24, max: 30 },
        ...(cameraDevice
          ? { deviceId: { ideal: cameraDevice } }
          : { facingMode: { ideal: cameraFacing } }),
      },
      audio: false,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    toast(
      name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Camera access was blocked. Allow the camera in your browser and try again.'
        : name === 'NotFoundError'
          ? 'No camera found. Plug one in and try again.'
          : 'Could not open your camera. Close other apps that use it and try again.',
      'error',
    );
    return false;
  }
  // The call may have ended while the permission prompt was open.
  if (!state.channelId) {
    for (const track of stream.getTracks()) track.stop();
    return false;
  }
  cameraStream = stream;
  const track = stream.getVideoTracks()[0];
  if (track) {
    try {
      track.contentHint = 'motion';
    } catch {
      /* older browsers do not know contentHint */
    }
    track.addEventListener('ended', () => void stopCamera());
  }
  changedCameras();
  await changeVideo('camera', cameraStream, true);
  return true;
}

/** Turns the camera off and takes the picture away from every peer. */
export async function stopCamera() {
  const stream = cameraStream;
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
  cameraStream = null;
  changedCameras();
  await changeVideo('camera', stream, false);
}

export function hasVideoLines(pc: RTCPeerConnection) {
  return videoLines.has(pc);
}

export function setVideoLines(
  pc: RTCPeerConnection,
  screen: RTCRtpTransceiver,
  camera: RTCRtpTransceiver,
) {
  videoLines.set(pc, { screen, camera });
}

export function rememberRemoteVideoLine(
  remoteId: string,
  role: VideoRole,
  stream: MediaStream,
) {
  const lines = remoteLineVideos.get(remoteId) ?? {};
  lines[role] = stream;
  remoteLineVideos.set(remoteId, lines);
}

export function placeRemoteVideo(remoteId: string, role: VideoRole, stream: MediaStream) {
  if (!remoteAnnounced.get(remoteId)?.[role]) return;
  const list = role === 'camera' ? remoteCams : remoteScreens;
  if (list.get(remoteId) === stream) return;
  list.set(remoteId, stream);
  if (role === 'camera') changedCameras();
  else changedScreens();
}

export function hideRemoteVideo(
  remoteId: string,
  role: VideoRole,
  stream?: MediaStream,
) {
  const list = role === 'camera' ? remoteCams : remoteScreens;
  if (stream && list.get(remoteId) !== stream) return;
  if (!list.delete(remoteId)) return;
  if (role === 'camera') changedCameras();
  else changedScreens();
}

/** Puts a named line back on screen from the signal, even without a mute event. */
export function refreshRemoteVideo(remoteId: string, role: VideoRole) {
  const announced = remoteAnnounced.get(remoteId) ?? {};
  announced[role] = true;
  remoteAnnounced.set(remoteId, announced);
  const stream = remoteLineVideos.get(remoteId)?.[role];
  if (stream) placeRemoteVideo(remoteId, role, stream);
}

/** The other side turned this picture off; remove it and its announcement. */
export function hideRemoteVideoSignal(remoteId: string, role: VideoRole) {
  const announced = remoteAnnounced.get(remoteId);
  if (announced) {
    delete announced[role];
    if (!announced.camera && !announced.screen) remoteAnnounced.delete(remoteId);
  }
  hideRemoteVideo(remoteId, role);
}

export function dropRemoteVideo(remoteId: string) {
  remoteLineVideos.delete(remoteId);
  remoteAnnounced.delete(remoteId);
  for (const map of [remoteScreens, remoteCams]) map.delete(remoteId);
  changedScreens();
  changedCameras();
}

export function clearVideosOnLeave() {
  if (screenStream) {
    for (const track of screenStream.getTracks()) track.stop();
    screenStream = null;
  }
  if (cameraStream) {
    for (const track of cameraStream.getTracks()) track.stop();
    cameraStream = null;
  }
  remoteCams.clear();
  remoteScreens.clear();
  remoteLineVideos.clear();
  remoteAnnounced.clear();
  changedCameras();
  changedScreens();
}
