// Shared socket state. The lifecycle module writes it, and the pong handler
// reads the last ping time from it without creating an import cycle.
type ConnectionState = {
  socket: WebSocket | null;
  attempts: number;
  started: boolean;
  timer: number | null;
  pingTimer: number | null;
  pingSentAt: number;
  // A socket can close for a second during a Wi-Fi handover. Remember the room
  // briefly so the call comes back by itself instead of leaving the user in a
  // silent screen with a "reconnect" button.
  interruptedVoice: { channelId: string; at: number; epoch: number } | null;
};

export const connectionState: ConnectionState = {
  socket: null,
  attempts: 0,
  started: false,
  timer: null,
  pingTimer: null,
  pingSentAt: 0,
  interruptedVoice: null,
};
