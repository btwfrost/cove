// Public socket surface. The lifecycle lives in ./socket/connection and the
// live event handlers are grouped by area under ./socket/events.
export { send, startSocket, stopSocket } from './socket/connection';
export { upsertGuild } from './chat';
export { joinVoice, leaveVoice } from './voice';
