// Public surface for voice state. The work lives in small, single-purpose modules.
export type { CameraFeed, ScreenShare, VoiceHealth } from './voice/types';

export { voiceHealthSnapshot, subscribeVoiceHealth } from './voice/health';

export { subscribeSelfLevel, selfLevelValue } from './voice/audio';

export {
  BITRATE_CHOICES,
  browserNoiseSuppressionEnabled,
  holdToTalkEnabled,
  noiseGateEnabled,
  personVolume,
  readPersonVolumesMap,
  setPersonVolume,
  setVoiceBitrate,
  voiceBitrate,
} from './voice/preferences';

export {
  cameraDeviceId,
  cameraFacingMode,
  cameraFeeds,
  cameraMirror,
  camerasVersion,
  flipCamera,
  isCameraOn,
  isScreenSharing,
  screenShares,
  screensVersion,
  setCameraDevice,
  setCameraMirror,
  startCamera,
  startScreenShare,
  stopCamera,
  stopScreenShare,
  subscribeCameras,
  subscribeScreens,
} from './voice/video';

export { setNoiseGate } from './voice/microphone';

export {
  applyStageRole,
  initVoice,
  joinVoice,
  leaveVoice,
  retryVoice,
  setBrowserNoiseSuppression,
  setCallDialing,
  setDeafened,
  setHoldToTalk,
  setMuted,
  setPushToTalk,
  setStageHand,
  stageSpeakAction,
  switchMicrophone,
  switchOutputDevice,
  voiceChannelId,
  voiceRoomEpoch,
} from './voice/control';

export {
  handleSignal,
  onRemoteJoined,
  onRemoteLeft,
  onServerJoined,
} from './voice/peers';
