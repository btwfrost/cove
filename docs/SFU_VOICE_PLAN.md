# SFU voice plan

This document is the plan for moving Cove voice from the peer-to-peer mesh to
a Selective Forwarding Unit (SFU). An SFU receives each speaker's audio or
video once and forwards it to every listener. That removes the mesh limits:
today a room holds 8 people and a stage holds 16 people with 8 speakers,
because every browser sends its media to every other browser.

The goal is not only larger rooms. It is also:

- receive-only stage listeners: an audience member never opens a microphone
  or video sender;
- Go Live streaming: one stream in, many viewers out;
- screen share with tab or system audio;
- room-level scale (hundreds of listeners) and better mobile battery life;
- a path to noise suppression and video backgrounds without full mesh upload.

The plan keeps the current mesh path as a fallback. Deployments without an
SFU, and small calls, continue to work exactly as they do now.

## Current state

- The hosted instance uses `RTCPeerConnection` in a full mesh. Each peer
  creates one connection per other participant.
- Signaling runs in `server/realtime/voiceHandlers.mjs` and the room state is
  in `server/rooms.mjs`. Cross-machine presence uses `server/bus.mjs` with
  internal peer posts, and voice seats are mirrored between Fly machines.
- Permissions and admission (channel access, timeout, membership screening,
  voice admission caps, stage speaker limits) are enforced on the Cove server
  before a join or a seat change is announced.
- Client voice code lives in `src/lib/voice/` with UI in
  `src/components/chat/voiceStage.tsx` and the call dock.
- Rooms are announced over the existing `/ws` socket. On the hosted instance,
  media goes between browsers and not through the Cove Node process.
- Optional LiveKit SFU support is built in Node and Rust: join tokens, browser
  audio transport in both web clients, webhooks and server API enforcement (see
  "Built so far"). The hosted instance does not enable it; mesh stays the
  default when no SFU is configured and the fallback if SFU fails.

## Built so far

- `POST /api/channels/:channelId/voice/sfu-token` (signed in) returns
  `{ enabled, url, room, token, expiresAt, canPublish }` for voice and stage
  channels, or `503` when SFU settings are missing.
- Settings come from shared `SFU_URL`, `SFU_API_KEY` and `SFU_API_SECRET`
  (the secret must be at least 16 characters), with optional per-region
  overrides `SFU_URL_<REGION>`, `SFU_API_KEY_<REGION>` and
  `SFU_API_SECRET_<REGION>` chosen by the machine's `FLY_REGION` (each missing
  regional value falls back to the shared one). Webhook verification and the
  page CSP use every configured SFU (shared plus each regional URL); the Node
  and Rust clients both implement this.
- The token is an HS256 LiveKit-compatible JWT with `iss` = API key,
  `sub` = user id, `name` = display name, `iat`/`nbf`/`exp` (two hours,
  clamped between 30 seconds and one day), JSON `metadata`
  `{ guildId, channelId, role, displayName }` and `video`
  `{ room: 'channel:<channelId>', roomJoin: true, canPublish, canSubscribe: true, canPublishData: false }`.
- Before minting, the server checks channel view access, membership screening
  and timeouts. Voice channels get `canPublish: true`. For stages, only a user
  already seated as a speaker by the stage controls gets `canPublish: true`,
  and never when there are more speakers than the 8-speaker cap; every listener
  gets `canPublish: false`. This shares the stage seat decision with
  `voiceHandlers.mjs` instead of granting publish to an empty stage, so two
  people cannot both mint publishing tokens before joining. Minting is limited
  to 60 tokens per minute per user.
- The pure minter and verifier live in `server/sfu.mjs` and are covered by
  `scripts/checks/sfu-token.mjs` and the `sfu.mjs` feature check.
- Both web clients now have browser SFU transport for server `voice` and
  `stage` rooms, using the LiveKit browser SDK bundled at `/livekit-client.js`
  (Rust `cove-web` serves its copy at `/assets/livekit-client.js`; Apache-2.0),
  loaded only when the matching token endpoint returns enabled, with every
  configured SFU origin and its ws/wss form added to the browser-page
  `connect-src` CSP (`/api/*` CSP is unchanged). The Rust `cove-web` client
  joins the SFU first; while connected it does not open mesh peer connections,
  and mesh is used only when SFU is disabled, SDK load or connect fails, or the
  SFU disconnect event fires. The Node React client (`src/lib/voice/sfu.ts`)
  joins the SFU for server voice/stage, publishes the microphone for speakers,
  keeps mesh connections for camera and screen share with their audio senders
  cleared while SFU audio is active, restores mesh audio on fallback or
  disconnect, reconnects a promoted stage speaker, unpublishes on demotion,
  shows an `SFU` chip in the voice dock while connected, and requests
  `/api/dms/:id/call/sfu-token` or `/api/hangouts/:id/call/sfu-token` for
  DM/group/hangout calls when `SFU_DM=1` (stays on mesh when the flag is off or
  the SFU fails). The Rust `cove-web` client now also requests the
  DM/group/hangout token routes when `SFU_DM=1`, pauses mesh audio senders
  while SFU is connected and restores them on fallback/disconnect, and
  publishes or unpublishes stage audio on the same SFU connection when a
  listener is promoted or demoted. Transport is chosen per client: if one
  client falls back to mesh while others stay on SFU, the two sides do not
  exchange audio (a mixed SFU/mesh call does not bridge the transports).
- Live test against a real local LiveKit server 1.14.1 (Docker, one node,
  `127.0.0.1:7880`) passed: two browser tabs both showed `SFU` and `Connected`,
  each opened one WebRTC connection, LiveKit logged both `starting RTC session`
  and `mediaTrack published` entries, and local and remote speaking chips
  toggled on and off with real speech audio. The Node React client passed a
  separate live check (`scripts/checks/voice-sfu-client.mjs`) against a real
  local LiveKit 1.14.1 server: two browsers exchanged a 440 Hz SFU audio tone,
  both showed the `SFU` chip, mesh camera and screen video still flowed while
  SFU audio was active, a disabled-SFU 503 fell back to mesh audio, and a stage
  listener was promoted and demoted correctly. This covers one local SFU only;
  mic device switch while SFU is active, a mid-call SFU network drop, remote TLS
  LiveKit, a mixed SFU/mesh call, production SFU capacity, per-region routing
  and Node React DM/hangout SFU calls in a live browser were not live-tested.
  The Rust `cove-web` SFU path later passed 54 live checks in
  `scripts/checks/rust-sfu-live.mjs` against LiveKit 1.14.1: two-way server
  voice tone, mesh audio silent during SFU, signed webhook cleanup,
  normal-leave `RemoveParticipant`, stage promote/demote on one connection,
  DM and hangout SFU calls, active channel delete `DeleteRoom`, Twirp admin
  calls received by LiveKit, and 503 mesh fallback.
- LiveKit server API enforcement is built in Node and Rust: best-effort Twirp
  `UpdateParticipant`, `RemoveParticipant` and `DeleteRoom` calls over HTTP
  with a 10-minute HS256 admin JWT (`roomAdmin` with the room, or `roomCreate`
  for deletes) and a 2.5 s timeout, sent to every configured SFU.
  `SFU_SERVER_API=off` disables them. Stage invite/audience changes update the
  participant's publish permission; channel/DM/hangout leaves, kicks,
  timeouts, permission/role losses, stage seat evictions and channel/server
  deletes remove participants or close rooms. Bare channel ids map to
  `channel:<id>`. In the live LiveKit 1.14.1 check, `UpdateParticipant` on
  stage promotion and demotion, `RemoveParticipant` on leave and `DeleteRoom`
  against an active Rust channel all reached LiveKit; the Rust live check now
  also exercises all three Twirp methods against a real LiveKit server.
- SFU webhooks are built in Node and Rust at `POST /api/sfu/webhook`.
  LiveKit signs the raw body with an HS256 JWT in `Authorization` (bare or
  `Bearer`), `iss` = one of the configured SFU API keys, required `exp` with 10 s tolerance and
  optional `nbf`, and `sha256` = base64 SHA-256 of the raw body. The route is
  mounted before the cross-site guard and JSON reader, answers 503 when SFU
  settings are missing, 401 for bad auth, 400 for a bad event and 200
  `{ok:true}` for accepted or duplicate events (event ids deduped 10 minutes),
  and handles `participant_left` (remove that user's seat) and `room_finished`
  (clear the room), broadcasting `voice:leave`. Verification uses every
  configured SFU secret; room names `channel:<id>`, `dm:<id>` and
  `hangout:<id>` map to the channel id or `dm:`/`hangout:` seat key. DM and
  hangout leaves clear the local seat, announce to the DM/hangout topic and
  evict peer seats; the live test with a real local LiveKit 1.14.1 server
  passed on both Node and Rust, and Node checks live in
  `scripts/checks/sfu-webhook.mjs` while Rust tests live in
  `tests/sfu_webhook.rs`. Only `participant_left` and `room_finished` are
  handled; join/track events and server API reconciliation on reconnect are
  not built.
- DM/group/hangout SFU join tokens exist in Node and Rust behind `SFU_DM=1`:
  `POST /api/dms/:dmId/call/sfu-token` and
  `POST /api/hangouts/:hangoutId/call/sfu-token` check accepted membership (or
  the hangout member list), rate limit, and return a speaker token for
  `dm:<id>` or `hangout:<id>` with metadata `{dmId|hangoutId, channelId, role,
  displayName}`. Both web clients use these routes when the flag is on; Rust
  `cove-web` DM and hangout SFU calls passed the live LiveKit browser check.
  Covered by the `sfu.mjs` feature check, Rust `tests/sfu_calls.rs` and
  `scripts/checks/rust-sfu-live.mjs`; Node React DM/hangout SFU calls in a live
  browser were not run.
- Not built yet: Go Live/video publishing through the SFU, SFU-mode room and
  stage cap increases, multi-node SFU per region, server API state
  reconciliation, and production SFU deployment on Fly. Room and stage caps
  are unchanged; DM, group and hangout calls stay on mesh unless `SFU_DM=1`
  with a configured SFU in either web client.

## Recommended architecture

Use a dedicated SFU product, not a hand-written media server in `server/`.

### Option A: LiveKit (recommended for phase 1)

- Open-source SFU with a managed cloud and a self-hostable single binary
  (`livekit-server`, Go). Clients use `livekit-client` (WebRTC + WebSocket
  signaling); servers mint short-lived JWT join tokens and can call the
  LiveKit server API for room metadata, mute, remove participant, and webhooks.
- Fits Cove's deployment: one SFU process per Fly region, close to the Cove
  machine in the same region, with a shared Redis or NATS for multi-node SFU
  later.
- Gives receive-only listeners, stage roles, simulcast, dynacast, Go Live
  (one stream to many viewers), screen share audio, noise suppression
  (`RNNoise` / Krisp in client SDK), virtual backgrounds, end-to-end
  encryption (optional), recording and webhooks out of the box.
- License: Apache 2.0 for the server; client SDK is Apache 2.0. Cloud pricing
  is per participant-minute; self-hosting avoids per-minute fees but needs
  bandwidth and TURN/SFU capacity.

### Option B: mediasoup (if we want a Node-native SFU we operate)

- Node library with workers in C++. Full control over transports, producers
  and consumers, and no extra product dependency. But Cove must build and
  operate its own signaling, room lifecycle, TURN, multi-region placement,
  client SDK, recording, and monitoring. More work and more failure modes.

### Option C: Cloudflare Calls / Realtime

- Managed SFU close to Cloudflare's edge; low operations cost, but a newer
  API and a different data path from Fly. Good for a quick prototype, less
  control over stage semantics and server-side permissions.

**Choice:** phase 1 with LiveKit self-hosted on Fly (one SFU machine per
active region), with a managed LiveKit Cloud fallback for regions without a
self-hosted SFU. Keep the mesh code for small rooms and as the rollback path.

## Target topology

```
Browser (Cove web app)
  |  HTTPS + /ws (Cove API, permissions, signaling, room state)
  v
Cove app machine (region iad)  ---- internal bus ----  Cove app machine (region lhr)
  |  LiveKit server API (server SDK, mint tokens, kick, mute)
  v
LiveKit SFU (region iad)  <-- WebRTC media (Opus audio, VP8/H264 video, screen) --> Browsers
  |
  +--> webhook events -> Cove /api/sfu/webhook (participant left, room finished)
```

- Each Cove machine talks to the SFU in its own Fly region (`SFU_URL_IAD`,
  `SFU_URL_LHR`, ...). The token includes the room name `channel:<channelId>`
  and a region hint.
- Cove remains the source of truth for who may join, speak, listen, or share.
  The SFU is told about role changes and removals through its server API.
- LiveKit webhooks update room state if a browser crashes or loses the
  connection. The existing `/ws` room events stay for UI presence and other
  clients; SFU participant events reconcile with them.

## Data model and state

No new user-facing tables are required for phase 1. Add operational fields
where needed:

- `channels.sfu_mode`: `inherit` (default), `mesh`, or `sfu`; a server-level
  `guilds.voice_mode` can force mesh for self-hosted deployments without an
  SFU.
- `voice_participants` in memory stays the room snapshot. Extend it with
  `transport: 'mesh' | 'sfu'`, `sfuIdentity`, and `role: 'speaker' | 'listener'`
  so existing sockets and bus updates keep working.
- A short-lived `voice_join_tokens` cache (in memory or the existing rate
  limiter) prevents minting a token for every reconnect; the token itself
  carries the grant and is never stored in a table.
- Optional `voice_usage` table for minutes per guild/user (for plan limits,
  operator metrics and cost control).

## Signaling flow

1. Client sends `voice:join` over `/ws` with `{channelId, sfu: true}`.
2. Cove runs the existing admission checks: channel visibility, timeout,
   screening, voice admission caps, stage role rules. On failure it returns
   `voice:error` as today.
3. Cove picks the SFU region, mints a LiveKit token:
   - `identity = userId` (unique per user in the room);
   - `room = channel:<channelId>`;
   - `canPublish = true` only for speakers (listeners on a stage get
     `canPublish: false`, so no sender is created);
   - `canSubscribe = true`; `canPublishData = false` until needed;
   - metadata includes `{role, displayName, avatarUrl, muted}`.
4. Cove sends `voice:sfu` over `/ws` with `{url, token, mode}` and adds the
   participant to the room snapshot with `transport: 'sfu'`.
5. Client connects to LiveKit, publishes microphone (and camera/screen when
   enabled), and subscribes to other tracks. Stage listeners connect with
   `canPublish: false` and never call `getUserMedia`.
6. Client sends `voice:state` updates (mute, deafen, speaking, camera/screen)
   over `/ws` as it does now, and also listens for LiveKit track events.
7. On leave, kick, ban, timeout, role change or stage move, Cove calls the
   LiveKit server API to remove the participant or update permissions, and
   sends the same `/ws` events as today.
8. Reconnect: client refreshes `/ws` state, requests a new token if its
   token expired (tokens live 2 hours), and rejoins the LiveKit room. A
   short grace window (10 seconds) keeps the seat while the browser retries.

Bus events between Cove machines need one new message: `voice:sfu-kick` with
`{channelId, userId, reason}` so a kick on machine A removes the participant
from the SFU in the same region; the SFU regional affinity means the join
token's SFU host must be known to the machine that handles the kick, or the
kick is routed over the internal bus to the owning machine.

## Stage channels with an SFU

- Stage model stays the same: speakers can publish audio, listeners cannot.
- On `canPublish: false`, `livekit-client` does not create an audio sender.
  This is the receive-only listener change.
- Raise hand, invite to speak, move to audience map to LiveKit permission
  updates (`canPublish` toggle) plus the existing stage events.
- Speaker cap becomes a Cove policy (for example 8 speakers) independent of
  room size; listener cap rises to hundreds per stage (bounded by SFU capacity
  and plan limits).
- Go Live uses LiveKit's simulcast and dynacast: one publisher, many viewers.

## Security

- SFU join tokens are short-lived (2 hours), bound to one room and one user,
  signed with a per-region API secret, and only minted after Cove's normal
  access checks succeed.
- Never expose the LiveKit API secret to the browser. The browser receives
  only the signed token and SFU URL.
- SFU webhooks are verified with the LiveKit webhook signature; reject any
  event without a valid signature, require `exp`, and dedupe event ids for
  10 minutes for replay protection.
- Participants are identified by Cove user id; the SFU cannot grant
  permissions, only follow `canPublish` in the token.
- Kick/ban/timeout/role changes revoke access at the SFU immediately; the
  existing `/ws` eviction path must also call the SFU kick and not only
  remove the participant from the local snapshot.
- Network: run SFU machines with Fly private networking to Cove machines;
  open only the WebRTC UDP port range and TLS/WSS on the SFU hostname.
- Rate limits: join token minting shares the existing voice join budget;
  token refresh is allowed for the same user and channel without counting as
  a new join.
- Optional E2EE (LiveKit supports it) for DMs and private rooms; note that
  server-side bots/recording cannot read E2EE media.

## Migration phases

### Phase 0: spike and decision (1-2 days)

- Deploy LiveKit on one Fly region with a test app; confirm WebRTC through
  Fly and TURN over 443 in a restricted network.
- Measure audio quality, join time and reconnect on two continents.
- Decide managed vs self-hosted for phase 1; write the cost note.

### Phase 1: DM and group calls (3-5 days)

- The channel voice/stage token endpoint and the DM/group/hangout token
  routes behind `SFU_DM=1` are built; the React client routes new direct calls
  to the SFU when the flag is on. The flag is off by default until staging use
  passes.
- Client voice module gets a transport abstraction (`mesh` and `sfu`);
  shared UI call controls stay unchanged.
- Keep mesh as the default until one week of staging use passes.

### Phase 2: server voice rooms (1 week)

- Route voice channels to the SFU when `channels.sfu_mode = 'sfu'` or the
  server default is SFU. Raise the voice room cap (for example 50, then 200)
  behind a server setting.
- SFU webhook handling is built (seat cleanup on `participant_left` and
  `room_finished`); add reconciliation with `voice_participants` for the
  remaining event types.
- Extend cross-machine tests: join on two machines, kick across machines,
  SFU webhook cleanup after a dropped browser.

### Phase 3: stage channels (1 week)

- Stage listeners use `canPublish: false` over SFU; remove the muted-sender
  workaround on the mesh path.
- Raise the stage cap above 16 with a speaker cap of 8; keep the existing
  raise-hand and speaker controls.
- The ordered talk-on queue is already built (raised hands sort by
  `handRaisedAt`); stage text chat remains a separate UI batch.

### Phase 4: Go Live, screen share audio, extras (1-2 weeks)

- Go Live: one video publisher, viewer-only stage with SFU subscriptions.
- Screen share with tab/system audio through `getDisplayMedia({audio: true})`.
- Noise suppression and video backgrounds from the client SDK.
- Per-user soundboards: keep clips in the SFU room by publishing a short
  audio track or playing locally to all subscribers through a room data
  message that triggers client-side playback.

### Phase 5: cleanup and scale (ongoing)

- Multi-node SFU per region (Redis/NATS) and autoscaling by participant count.
- Region selection for rooms and calls.
- Metrics: join success rate, time to first audio, packet loss, jitter, MOS
  estimates, SFU CPU/bandwidth, reconnect rate.
- Alerting on SFU webhook lag, token mint failures and SFU CPU saturation.

## Cost model (order of magnitude)

- Self-hosted LiveKit on Fly: one shared-cpu or performance machine per
  active region plus egress bandwidth. Egress dominates: Opus audio is about
  50 kbps per stream, so 100 listeners on one speaker is roughly 5 Mbps
  outbound; video simulcast costs much more. Budget per-machine egress and
  cap room sizes per plan.
- Managed LiveKit Cloud: per participant-minute pricing; simpler operations,
  and it autoscales. Good for a launch fallback before committing to
  self-hosted capacity in every region.
- Existing mesh stays free for small rooms (up to 8), so default deployments
  without an SFU keep their current cost.

## Test plan

- Unit: token minting checks (permissions, stages, timeout, screening,
  region choice, token claims), SFU mode selection and webhook signature
  verification.
- Integration (feature checks): two clients join a voice channel in SFU mode
  with a mock SFU HTTP API; verify token grants, kick/ban/timeout eviction
  calls, stage listener `canPublish: false`, role changes update permissions.
- Browser: real WebRTC through a staging SFU with fake media devices, verify
  audio reaches the other browser, listener sends no RTP, reconnect after
  network loss, and kick removes audio.
- Load: 100 listeners on one speaker in one region, then 2 regions; measure
  SFU CPU and egress.
- Rollback drill: turn the feature flag off and confirm new rooms use mesh
  and existing rooms drain without a server restart.

## Open questions

- Managed LiveKit Cloud vs self-hosted Fly SFU for launch: depends on measured
  egress pricing and region coverage.
- Whether to keep mesh for DM calls or send all calls through the SFU for
  simpler code and consistent noise suppression.
- Plan limits for room size and Go Live viewers.
- Recording: LiveKit Egress can record rooms, but storage cost and consent
  rules need a product decision.
