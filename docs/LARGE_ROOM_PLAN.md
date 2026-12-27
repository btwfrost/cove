# Large voice room plan

Checked: 27 December 2026. Prices are public list prices in US dollars on that
date; check them again before a purchase. This is a plan and cost estimate,
not a quote or a promise.

This document is the next step after [`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md).
It sets a target for rooms above 8 people and stages above 16 people, a
staging test with pass criteria, a capacity and cost estimate, and the
decision points before the hosted instance turns an SFU on.

## Short decision

- Keep the hosted instance on peer-to-peer mesh for normal use. It costs no
  per-minute fee and works well up to 8 people in a voice room and 16 people
  in a stage with at most 8 speakers.
- Do **not** raise the room or stage caps on production yet.
- Run a staging test of the existing LiveKit SFU path first: one self-hosted
  LiveKit 1.14.x server on Fly in `iad`, with the Node web client and the Rust
  web client. Use the existing flags (`SFU_URL`, `SFU_API_KEY`,
  `SFU_API_SECRET`, `SFU_DM=1` on staging only).
- After the staging test passes, the first production limits should be small:
  **30 people in a voice room** and **100 listeners with 8 speakers in a
  stage**. Raise them only when measured CPU, egress and join quality support
  it. A second step can try 500 listeners.
- Use LiveKit Cloud only as a test target or a short-term fallback. Its free
  Build plan has 5,000 WebRTC participant-minutes a month and 100 concurrent
  participants, so it cannot hold a regular 100-listener stage. Self-hosted
  LiveKit on Fly is much cheaper for audio-only rooms if a small Machine holds
  the CPU.
- Keep mesh as the automatic fallback in both web clients. If the SFU is off
  or fails, a call stays on mesh as it does today. A mixed SFU/mesh call does
  not bridge audio, so every client in one room must pick the same transport;
  the room mode must be decided on the server, not per client.

## What is already built

The SFU path in Node and Rust is built and has passed local live checks
against LiveKit 1.14.1 (see `SFU_VOICE_PLAN.md` for the full list):

- join token route `POST /api/channels/:channelId/voice/sfu-token` with
  `canPublish: false` for stage listeners, plus DM/group/hangout token routes
  behind `SFU_DM=1`;
- LiveKit browser transport in the Node React client and the Rust `cove-web`
  client, with mesh fallback;
- webhook verification at `POST /api/sfu/webhook` and server API calls
  (`UpdateParticipant`, `RemoveParticipant`, `DeleteRoom`);
- local live tests: two-way audio, stage promote/demote on one connection,
  mesh silence while SFU audio runs, webhook cleanup, and 503 fallback.

Hosted production does not set the SFU variables, so production stays on
mesh. Room and stage caps are still the mesh values everywhere.

## Capacity estimate

Audio-only rooms are light. Cove offers Opus voice quality at 24, 32 and
48 kbps. For planning, use **about 60 kbps per listener** of downstream
server egress. LiveKit's published large-audio-room benchmark (10 speakers,
3,000 listeners) measured about 23 MB/s out, which is about 61 kbps per
listener, including protocol overhead.

| Room shape | Downstream bandwidth | Egress per hour | Fly egress at $0.02/GB (North America) |
| --- | ---: | ---: | ---: |
| 30 listeners, 1 speaker | about 1.8 Mbps | about 0.8 GB | about $0.016 |
| 100 listeners, 1 speaker | about 6.1 Mbps | about 2.8 GB | about $0.055 |
| 100 listeners, 8 speakers talking | up to about 49 Mbps | up to about 22 GB | up to about $0.44 |
| 500 listeners, 1 speaker | about 31 Mbps | about 14 GB | about $0.28 |
| 1,000 listeners, 1 speaker | about 61 Mbps | about 28 GB | about $0.55 |
| 3,000 listeners, 1 speaker | about 184 Mbps | about 83 GB | about $1.66 |

Notes:

- The per-listener figure assumes one active speaker stream. A stage with 8
  speakers who talk at the same time can send up to 8 audio streams to each
  listener, so the rows above with 8 speakers are a worst-case planning bound.
  Normal conversation is closer to one or two active speakers at a time.
- Audio is small compared with video. Go Live video and camera video will
  cost much more; use simulcast and dynacast before raising video limits.
- Fly bills outbound bandwidth with no included monthly allowance on current
  plans: $0.02/GB in North America and Europe, $0.04/GB in Asia Pacific,
  Oceania and South America, and $0.12/GB in Africa and India. Inbound data
  and in-region private traffic are free. A Cloudflare TURN relay for mesh
  calls is separate and is not in these numbers.
- LiveKit self-hosting needs a public hostname with TLS (ports 443 and 80),
  UDP 50000-60000, WebRTC over TCP on 7881/TCP, TURN on 3478/UDP and TURN/TLS
  on 443 with a separate TURN hostname. A Fly Machine must be checked for UDP
  port-range support in the staging spike. If the full UDP range is not
  usable, TURN/TLS on 443 is the fallback.
- LiveKit recommends compute-optimized Machines and 10 Gbps Ethernet for
  large production deployments. Its benchmark used a 16-core machine. A
  shared-cpu-1x Machine is only a starting point for staging; measure CPU
  and move up when it reaches about 70%.

## Cost scenarios

Fixed and per-month costs for the hosted instance's current region (`iad`):

- Fly `shared-cpu-1x` 256 MB: $2.19/month; 512 MB: $3.69/month; 1 GB:
  $6.70/month. Prices are for 30 days of runtime.
- A dedicated public IPv4 costs $2.00/month if one is needed; shared Anycast
  IPv4 and IPv6 are free. No separate NAT fee is listed.
- Fly has no managed TURN product that we could confirm. LiveKit includes a
  TURN server in the SFU process, on its own hostname.

LiveKit Cloud list prices on 27 December 2026:

| Plan | Price/month | Included WebRTC participant-minutes | Overage | Concurrent | Downstream data |
| --- | ---: | ---: | ---: | ---: | ---: |
| Build | $0 | 5,000 (hard cap) | not offered | 100 | 50 GB included |
| Ship | from $50 | 150,000 | $0.50 per 1,000 | 1,000 | 250 GB, then $0.12/GB |
| Scale | from $500 | 1,500,000 | $0.40 per 1,000 | 5,000 | 3 TB, then $0.10/GB |

Participant-minutes count every connected listener. One hour of 100 listeners
is 6,000 participant-minutes; 500 listeners is 30,000; 1,000 listeners is
60,000. For 100 listeners for 10 hours the downstream data is about 28 GB,
inside both Build's 50 GB and Ship's 250 GB; the minute limits bind first.

Estimated monthly cost for a 100-listener stage (one speaker) used for 10
hours a month:

- Self-hosted: $3.69 for a 512 MB shared-cpu-1x Machine + about 28 GB ×
  $0.02 = **about $4.25/month**, if that Machine handles the CPU.
- LiveKit Cloud Ship: 60,000 minutes fit inside the included 150,000, so
  **$50/month**. Build's free allowance runs out after about 50 minutes of a
  100-listener stage.
- LiveKit Cloud Scale: **$500/month** minimum, not justified for this size.

Estimated monthly cost for a 500-listener stage used for 10 hours a month:

- Self-hosted: $3.69 + about 138 GB × $0.02 = **about $6.45/month**, again
  only if the Machine's CPU holds 500 listeners. Measure it before relying
  on a shared CPU.
- LiveKit Cloud Ship: 300,000 minutes = $50 + 150,000 extra × $0.50/1,000 =
  **$125/month**.
- LiveKit Cloud Scale: 300,000 minutes fit inside 1.5 million, so
  **$500/month**.

Takeaways:

- Self-hosted audio-only SFU costs tens of dollars a month at most when CPU
  fits on one small Machine. Egress is the variable to watch.
- LiveKit Cloud is useful for a quick test and for regions without a Fly SFU,
  but its monthly minimum and per-minute charges are high for a free service
  with occasional large stages. The free Build plan is too small for a
  100-listener stage.
- Keep the Fly spend alert at $10 (item 7) and review the monthly usage
  check; a stage that reaches 500 listeners for many hours can cross that
  alert on egress alone.

## Staging test plan

1. **Local check first:** rerun `scripts/checks/rust-sfu-live.mjs` and
   `scripts/checks/voice-sfu-client.mjs` against LiveKit 1.14.1 in Docker to
   confirm the current code path still passes before deploying.
2. **Staging SFU on Fly:** create a small staging app in `iad` (use a name
   such as `cove-staging-voice`, not production) with one LiveKit 1.14.x
   Machine, a TLS hostname, a TURN hostname, and the required UDP/TLS ports.
   Confirm a browser in a restricted network can connect over TURN/TLS on
   443.
3. **Wire staging Cove:** set `SFU_URL`, `SFU_API_KEY`, `SFU_API_SECRET`,
   and `SFU_DM=1` on a staging Cove app only. Add the SFU origins to the CSP
   through the existing variables. Do not set them on production.
4. **Functional checks:** two real browsers exchange speech audio in a server
   voice room, a stage listener joins with `canPublish: false` (no audio
   sent), promotion and demotion work, a kick removes the participant, a
   dropped browser clears its seat through the webhook, and stopping the SFU
   falls back to mesh. Check the Node and Rust web clients.
5. **Load test:** use headless fake-media clients or LiveKit's load-test
   tool to join 30, 100 and then 300 listeners to one stage in one region.
   Record CPU, memory, egress bytes per hour, join time, reconnect time, and
   packet loss. Run at least one 60-minute 100-listener test. Then repeat
   with 8 speakers talking at once.
6. **Pass criteria for the first production cap (100 listeners, 8 speakers,
   30-person voice rooms):** CPU stays under 70% with headroom, no audio
   drops or failed joins in a 60-minute run, join time stays within about
   2 seconds of the mesh baseline, measured egress is within 20% of the
   estimate, and the mesh fallback works when the SFU is stopped. Record
   results in this file or a linked note.
7. **Rollback:** remove the SFU variables or turn the SFU-off switch on; new
   rooms use mesh. Existing SFU rooms drain when participants leave. No
   database migration is needed for phase 1.

## Limits and enforcement

- The server must decide `mesh` or `sfu` for a room before clients join, so
  one client cannot choose SFU while another chooses mesh.
- Enforce caps on the server: start with voice room 30 and stage 100
  listeners / 8 speakers after the staging pass. Keep 8 speakers as the
  normal stage cap until a load test shows more is safe.
- Do not raise caps for every self-hosted deployment. Self-hosted instances
  without SFU variables keep the mesh caps (8 in a room, 16 in a stage).
- Add a cost guard: a per-room listener cap and an operator switch to turn
  SFU off. The existing spend alert and monthly usage check catch a surprise
  bill.

## Decision points

Turn the SFU on for hosted production only when all of these are true:

1. The staging test above passes, including TURN/TLS on a restricted network.
2. There is real demand for rooms over 8 people or stages over 16 people.
3. A small Fly SFU Machine holds the 100-listener target with CPU headroom,
   or the measured cost of a larger Machine is accepted.
4. The monthly Fly usage check and the $10 spend alert stay under the chosen
   budget.
5. The server-side room transport choice and rollback switch are in place
   and tested.

Revisit LiveKit Cloud when: a region has users but no local Fly SFU, a short
event needs burst capacity beyond the staging Machine, or self-hosting
becomes an operational burden. Revisit 500+ listener caps only after a
measured 500-listener test and a cost review.

## Open issues

- Mixed SFU/mesh rooms cannot exchange audio. The server-side room mode is
  required before production.
- Fly UDP port-range support for 50000-60000 and the TURN hostname need a
  real staging test.
- Multi-node SFU per region, Go Live video, and recording are not in this
  phase.
- Node React DM/hangout SFU calls and Rust camera/screen share while SFU is
  active are not yet live-tested; keep `SFU_DM` off for production until
  they are.

## Sources

- Fly resource pricing: https://docs.fly.io/about/pricing
- Fly pricing page: https://fly.io/pricing
- Fly egress IPs: https://docs.fly.io/networking/egress-ips
- LiveKit pricing: https://livekit.io/pricing
- LiveKit pricing data: https://livekit.com/pricing.md
- LiveKit quotas and limits: https://docs.livekit.io/deploy/admin/quotas-and-limits
- LiveKit self-hosting: https://docs.livekit.io/transport/self-hosting
- LiveKit benchmark: https://docs.livekit.io/transport/self-hosting/benchmark
- LiveKit server licence (Apache 2.0): https://github.com/livekit/livekit/blob/master/LICENSE
