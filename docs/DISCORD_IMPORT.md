# Importing a server from Discord

**The structure import ships today.** In the app, choose *Create a server* →
*Import from Discord*, paste the Discord server ID and a bot token for that one
server, read the preview, then import. It copies the server name, roles (with
colours), categories, text and voice channels, and channel topics. The Discord
server icon is not copied yet. The
token is held only for that request and is not stored. The public guide is at
`/import`.

What does **not** ship yet is below: members and message history are still a
plan. The rest of this document describes the shipped phase 1 and the order of
work for the phases that follow, so a later release can move a real community
without half-importing it.

## What people need

A Discord community usually wants, in this order:

1. The server name, icon and roles.
2. The channel list, including categories and channel topics.
3. Members, with their roles. Discord exports do not include passwords, so each
   person joins with their own Cove account.
4. Message history, if it exists. This is the expensive part: Discord offers no
   public export, and the official data package contains a person's own
   messages, not a server's.

## The only source we can rely on

Discord does not let a bot read a server's whole history without the owner's
cooperation and the message content privileged intent. Two honest paths exist:

- **Owner-assisted:** the owner installs a Cove import bot in their Discord
  server, grants the intents, and Cove reads the channels the bot can see. The
  owner stays in control while the bot runs.
- **File upload:** the owner uploads a Discord data package or a JSON file from
  a third-party exporter. This cannot carry other people's messages.

Start with the owner-assisted path. Do not scrape, and do not ask for a user's
token: that breaks Discord's terms and puts the person's account at risk.

## Phase 1: structure only (first release)

- A Discord bot application owned by Cove, with `bot` scope and the
  `Manage Channels` read side, `View Channels`, `Read Message History` and
  `Server Members Intent` where the owner can grant them.
- `POST /api/import/discord` starts a job with the server id and the bot token
  the owner supplies for that one server. Store the token only in memory for
  the length of the job; never write it to the database or the logs.
- Map: server name, roles (name, colour, position), categories, text and
  voice channels, channel topics, role permissions that have a Cove equivalent.
  Cove custom roles cap at 20, so merge or drop the rest and report what changed.
- Members: import the member list as invites, not as accounts. Each person gets
  one email invitation if the owner has their address, or a single join link the
  owner can post in Discord. Never create accounts for people.
- Show a dry-run preview first: counts of roles, channels and members, plus a
  list of things that cannot be imported. The owner confirms, then the job runs.

## Phase 2: messages

- Import into a channel only when the owner asks for that channel. Read newest
  1,000 messages first, then offer older pages.
- Keep the original author name as text (`old_name (Discord)`) because the
  author is not a Cove account. Do not create ghost accounts.
- Attachments: download only images and clips under the Cove limits, keep the
  original timestamp, and skip the rest with a count.
- Mark imported messages with `imported_from = 'discord'` so they can be
  filtered, and keep the original id for deduplication.

## Limits to state up front

- Discord rate limits make 100,000 messages a multi-hour job.
- Reactions, threads, pins and replies import only when their parent message
  imports; partial threads are confusing, so skip them and say so.
- Bots, webhooks, audit logs, emoji and stickers are out of scope for v1.
- The shipped import makes a new Cove server each time. A future merge job can
  add to an existing server only with an explicit "merge" flag.

## Data and safety

- The job runs on one worker with a queue table, not inside the API request.
- Every row is written in a transaction per channel, so a failed job can resume.
- Delete the job's token and any downloaded file at the end, including on
  failure. Log counts, never content.
- The owner can cancel. Cancelling leaves the already imported channels and
  reports which channel was in progress.
- The Discord bot must be removed from the server after the import; the plan
  page tells the owner to do it.

## Order of work

1. Dry run and structure import. Test with a 10-channel server.
2. Member invitations.
3. Message import for one channel, then paging.
4. Resume, cancel and clean-up.
5. A written page at `/import` that explains the steps and the limits.
