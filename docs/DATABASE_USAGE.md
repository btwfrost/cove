# Neon Postgres usage

Cove uses Neon Postgres. The free plan includes 100 CU-hours of compute and
0.5 GB of storage each month. This is how Cove keeps the database small and
lets compute sleep when the site is quiet, and what to check if usage climbs.

## What changed

| Path | Before | After |
| --- | --- | --- |
| `GET /api/bots` | One extra query for every bot (20 bots = 20 queries) | One query for all bots and one for all their servers |
| Bot authentication | Two `UPDATE`s on every token request | One `UPDATE … WITH` per bot per minute; no write on the other calls |
| Server bootstrap | A permission query for every channel (2 per channel on a cold cache) | One override query for all channels in the server |
| Bot channel list | A permission query for every channel | One override query for the whole list |
| Voice socket visible rooms | A permission query for every voice channel | One override query per server |
| Admin/member list | A profile query for every member | One member query for the server |

A message still asks which guild members may see the channel before it is
broadcast. Those answers live in the 15-second permission cache, so a busy
channel costs no new queries after the first fan-out. A quiet restricted
channel can pay that fan-out again after the cache expires. It is the next
candidate for batching if a large server becomes the main source of usage.

The permission cache is still 15 seconds by default. A role, channel or member
change clears it, so a new deny is never delayed by the cache. Do not raise
`COVE_PERM_CACHE_MS` unless you understand the multi-machine invalidation path.

## Counters and mentions

`metrics_daily` takes one write per event. `metric_once` takes one write and, on
its first row for the day, one more for the counter. A bootstrap writes one
`metric_once` row, a sent message one `first_message` row, and a visit one row
from the home page. They are small statements, but they are new: a busy day adds
a few thousand statements, not a few hundred thousand.

A mentioned message writes one more row into `mentions` for every person named
who can see the channel. The inbox reads those rows; it never searches message
text. A copied invite writes `users.invite_shared_at` once. A server or channel
notice choice is one row in `notification_prefs` and is cached for 30 seconds.
Daily `metric_once` keys are pruned after 45 days; first-message keys are kept as
HMACs, never raw user ids.

## What wakes the compute

Neon suspends compute after a few idle minutes. Every query below starts it
again, and the meter runs while it is awake, so a steady trickle of small
queries costs more than a short burst.

- **Bot polling.** Each `GET /api/bot/...` does one token lookup and wakes the
  compute. A bot that polls every second makes 2.6 million lookups a month
  before it does any work. Use the WebSocket gateway for events. Poll no faster
  than every 5–10 seconds, and stop polling when the bot is idle.
- **Bootstrap on every reconnect.** One bootstrap is cheap now, but a client
  that reconnects in a loop is not. Fix the network, not the cache.
- **Status page.** `/api/status` runs three table counts, cached for 5 seconds.
  Do not poll it every second from a monitor.
- **Health.** `/api/health` does not touch the database. The Fly check uses
  `/api/config`, also without a query.
- **Media pruning and retention.** Each upload and each delete is a statement.
  They are rare and bounded by the upload rate limit.
- **Messages and reactions.** These are one or two writes per action and are
  unavoidable. Rate limits and client debouncing keep them bounded.

A quiet server should keep no connections open. Cove changes a pooled Neon URL
to the direct host so an idle backend does not hold the compute awake. Set
`DB_POOLER=1` only when many serverless clients need pooling.

## How to check

The Neon Console shows compute hours, storage and query volume for the current
billing period. The daily workflow in `.github/workflows/quota.yml` checks the
same free allowance with `NEON_API_KEY` and `NEON_PROJECT_ID`, opens an issue at
75% and updates it at 90%. It reads the Neon API directly, so the check does not
wake the database.

If compute hours climb, find the endpoint that woke the compute. The common
causes are a polling bot, a reconnect loop, a monitor on `/api/status`, or a new
per-item loop in a route. Remember that the bot listing also needs one query for
the owner's manageable servers, so a page with bots is four statements, not two.

The API already has a 600 requests per minute per IP limit. A single bot token
has its own send limit. Those limits stop a runaway client from using the whole
database allowance.
