export type Send = (payload: Record<string, unknown>) => void;

export type Signal =
  | { kind: 'offer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'answer'; sdp: RTCSessionDescriptionInit }
  | { kind: 'ice'; candidate: RTCIceCandidateInit | null }
  | { kind: 'screen'; sharing: boolean }
  | { kind: 'camera'; on: boolean }
  | { kind: 'bye' };

export type VideoRole = 'camera' | 'screen';

/**
 * What the call can tell the person about a connection that is not working.
 * `relay` says whether this server hands out a TURN relay at all, so "no direct
 * path" can be told apart from "a relay is configured but the call still failed".
 */
export type VoiceHealth = {
  relay: 'unknown' | 'on' | 'off';
  failed: boolean;
  reason: string | null;
  retrying: boolean;
};

export type ScreenShare = { userId: string; stream: MediaStream; local: boolean };
export type CameraFeed = { userId: string; stream: MediaStream; local: boolean };
