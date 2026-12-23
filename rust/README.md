# Cove Rust workspace

Status: **Phase 1 and early Phase 2 in progress**. This workspace is real Rust
code for Cove, but it does not replace the live Node server yet. The basic
account flows are ported: password login, second factor, logout, sign-up with
optional email verification, code resend, forgot/reset password,
recovery-code sign-in, two-factor setup/enable/disable, email change and
verification, signed-in password change, account recovery codes, device
sessions, onboarding dismiss, invite-shared marker, usage limits, profile
field edits, appearance and server-layout writes, and media upload, read and
range serving with PostgreSQL byte storage. The R2 storage client, stored R2
object deletion, the media prune job, bootstrap, messages, calls, realtime
sockets and the rest of the API still live in Node. The web app and Windows
`.exe` are still TypeScript/Electron.

## Crates

- `crates/cove-protocol` — shared `serde` JSON types for the status, config,
  signed-in account and login/2FA/logout routes, with the same camelCase field
  names as the live API (not the full contract).
- `crates/cove-db` — embeds the shared SQL files from `server/migrations` and
  applies them with the same `schema_migrations` table, SHA-256 checksums and
  advisory lock as the Node server.
- `crates/cove-server` — `axum` HTTP service with:
  - `GET /api/status`
  - `GET /api/health`
  - `GET /api/push/key`
  - `GET /api/config`
  - `GET /api/me` (reads the real `cove_session` cookie, checks session
    expiry and suspension, and returns the Node account shape)
  - `PATCH /api/me` (sequential Node-order updates for display name, status,
    accent, bio and custom status, plus avatar/banner/background media UUID
    ownership and kind checks, clear/replace behavior and old background row
    removal; no `user:update` socket event is sent)
  - `PUT /api/account/appearance` (theme whitelist and default, background
    URL cleaning and media path support, dimension coercion/clamp, JSON store)
  - `PUT /api/account/server-layout` (rate limit, guild membership filter,
    guild/folder item cleaning, duplicate ids, folder name/color rules and
    entry/member caps, JSON store)
  - `POST /api/media` (sign-in and hourly per-user limit, all 13 media kinds,
    plan and kind byte caps, byte-based PNG/JPEG/GIF/WebP, MP4/WebM and
    audio checks, sticker dimensions, sound duration reader, file name
    cleanup, PostgreSQL bytes and old avatar/banner row pruning)
  - `GET /api/media/{id}` (UUID lookup, public profile and server images,
    private chat and DM checks with channel role and override permissions,
    guild emoji/sticker/sound membership checks, safe download headers,
    byte ranges and cache headers; rows that hold an R2 key return the Node
    502 answer because R2 is not ported)
  - `POST /api/auth/login` (address rate limit through the Cloudflare and Fly
    header trust rules with a socket-peer fallback, desktop minimum, optional
    Turnstile, bcrypt prehash and legacy password check, suspension,
    email-verification and 2FA challenge answers, `sessions` and
    `login_events` writes in one transaction, `cove_session` cookie)
  - `POST /api/auth/2fa` (challenge lookup and expiry, suspension,
    RFC 6238 TOTP with the Node one-step window, single-use hashed recovery
    codes, session creation and cookie)
  - `POST /api/auth/logout` (deletes the session row and clears the cookie;
    open realtime sockets are not closed because the Rust hub is not ported)
  - `POST /api/auth/register` (address limit, closed-signup switch, optional
    Turnstile, operator name, cleaned username/display name, password rules,
    optional email code through `COVE_EMAIL_DEBUG` or Brevo, default server
    with welcome/general/Lounge channels and invite, session and cookie when no
    email is needed)
  - `POST /api/auth/verify-email` (six-digit code with resend fallback hashes,
    expiry and attempt cap, suspension check, email-verified update, 2FA
    challenge branch, default server creation, session and cookie)
  - `POST /api/auth/resend-code` (IP and account limits, same public answer
    for unknown or verified accounts, debug code when mail is in debug mode)
  - `POST /api/auth/forgot-password`, `POST /api/auth/reset-password` and
    `POST /api/auth/recovery` (code hashing, limits, password change and
    session/challenge/reset/recovery-code removal in one transaction, TOTP
    left on for recovery-code sign-in, optional password-changed email)
  - `POST /api/2fa/setup`, `POST /api/2fa/enable` and `POST /api/2fa/disable`
    (password and authenticator confirmation, base32 secret and otpauth URL,
    eight hashed authenticator recovery codes, enable/disable with TOTP or a
    single-use recovery code, limits and conflict/error answers)
  - `POST /api/me/onboarding/dismiss`
  - `POST /api/me/email`, `POST /api/me/email/resend`, `DELETE /api/me/email`
    and `POST /api/me/email/verify` (current password and optional
    authenticator code, address checks, hashed codes with resend fallback,
    expiry and attempt caps, conflict recheck, email update with reset-code
    cleanup, background email-changed notice, debug codes in debug mode)
  - `POST /api/me/password` (current-password check, length and reuse rules,
    optional authenticator code, current session kept, other sessions,
    challenges and resets cleared in one transaction, background notice)
  - `GET/POST /api/me/recovery-codes` (count and creation time, replacement
    of eight hashed account recovery codes with password and optional
    authenticator checks)
  - `GET /api/limits` (messages, reports, media and operator-message usage
    counts from the database with the Node windows)
  - `POST /api/invites/shared` (first-share timestamp with COALESCE)
  - `GET/DELETE /api/account/sessions` and `DELETE /api/account/sessions/{id}`
    (signed-in devices with hashed ids and login history, revoke others or
    one device; the database changes, but open sockets are not closed)
  - `GET /api/names/policy`
  - PostgreSQL check and startup migrations when `DATABASE_URL` is set.

Brevo email uses the Node API payload and templates. In email debug mode the
code is logged and returned in the JSON answer. Sends update the shared
`mail_health` row. The Node mail health cache, failure alerts and sender list
check are not ported. Password-changed and email-changed notices are sent in
the background without realtime socket closure or peer-bus revocation, because
the Rust hub is not ported. Profile updates store media IDs and delete old
background rows, but Rust does not delete objects from an R2 bucket yet and
does not emit `user:update` events. Media uploads always store bytes in
PostgreSQL: the four `R2_*` variables are ignored, the R2 upload/read/delete
client and the media prune job are not ported, and rows that already hold an
R2 key answer 502 as Node does when R2 is not configured. The Node base
`/api` middleware rules are not ported yet: Rust media routes do not check
the Origin or `Sec-Fetch-Site` cross-site guard, do not use the Node per-IP
API read/write/media-read rate budgets, and do not set the global security
headers or the JSON `no-store` and `application/json; charset=utf-8` headers.
Node also inflates gzip request bodies before its raw reader; Rust reads the
request bytes as sent. Duplicate and bracket query values for `kind` and
`name` follow Node `qs` string coercion. Parity compares chosen binary media
headers, while JSON answers compare status, JSON shape and content class. The new profile and preference routes use
the Node JSON body rules: JSON content types only, a 96 KiB cap, objects or
arrays only, an empty body as an empty object, and a JSON `Bad request.`
error for malformed input. A length cap that cuts an astral character in the
middle stores U+FFFD where Node keeps a lone UTF-16 surrogate. The dummy bcrypt hash is built at startup so
the first unknown-account recovery request does the same one hash as a known
account.

## Run

```sh
cd rust
cargo fmt --check
cargo clippy --all-targets -- -D warnings
DATABASE_URL=postgres://postgres:test@127.0.0.1:5432/postgres cargo test
cargo run -p cove-server
```

`cove-server` reads `HOST`, `COVE_PORT` (or `PORT`), `DATABASE_URL`,
`VAPID_PUBLIC_KEY`, `SITE_ORIGIN`, `SUPPORT_EMAIL`, `OPERATOR_NAME`,
`OPERATOR_USERNAME`, `ALLOW_SIGNUP`, `TRUST_PROXY`, `TURNSTILE_SECRET_KEY`,
`TURNSTILE_SITE_KEY`, `BREVO_API_KEY`, `MAIL_FROM`, `MAIL_FROM_NAME`,
`COVE_EMAIL_DEBUG` and `FLY_REGION`. A `DATABASE_URL` that cannot be parsed
reports `database: "down"` and `ok: false` in state tests, and the binary stops
at startup instead of serving with a bad URL. It defaults to `127.0.0.1:8787`.
The Node server stays on that port in normal use, so pick another port when
running the Rust preview next to it.

The migration test uses `DATABASE_URL` when it is set. On a fresh database it
applies all 13 shared migrations and checks that a second run applies none.
It also checks the baseline checksum against Node's value, rejects a changed
already-applied migration and backfills an empty checksum. Without
`DATABASE_URL` the test is skipped.

The account tests use `DATABASE_URL` when it is set and skip without it. They
insert a real user and session, then check `/api/me` for a live, expired,
unknown and suspended session. They also check `/api/config` fields and the
desktop update flag. The auth tests cover login success, cookie attributes,
session and login-event writes, wrong password, unknown account, email login,
unverified email, suspension, 2FA challenge rows, 2FA TOTP and single-use
recovery codes, expired and suspended challenges, the 429 route limit per
address, old desktop refusal, logout and missing-database answers. The
register tests cover username-only sign-up with its default server, channels,
invite and session, validation and closed sign-up answers, email sign-up in
debug mode, wrong and resent codes, old-code fallback, the 2FA verify branch,
forgot/reset password with session and recovery-code clearing, and
recovery-code sign-in with single-use codes and TOTP kept on. The settings
tests cover two-factor setup/enable/disable and hashed recovery codes, email
change validation, resend, conflict handling and verification, password
change keeping the current session and clearing other sessions/challenges/
resets while keeping account recovery codes, recovery-code replacement with
two-factor checks, session listing and revocation, onboarding dismiss,
invite-shared COALESCE behavior and usage-limit windows and counts. The
profile tests cover sequential field updates, custom status cleaning, media
UUID/ownership/kind checks, background replacement and clearing, appearance
validation and stored JSON, and server-layout filtering, folders and stored
JSON. The media tests cover image upload, replacement pruning, range and cache
headers, all upload kinds and validation errors, file metadata and download
headers, plan caps, the hourly upload limit, channel role and override
permissions, DM access, guild emoji/sticker/sound membership reads and the
R2 row fallback. The edge
tests cover expired and attempt-capped email codes, suspended email verification,
unverified and limited forgot-password answers, and expired and
attempt-capped password reset rows. Unit tests cover TOTP RFC vectors,
password truncation, secure-cookie trust, name rules, email and code shape,
JavaScript string coercion and number coercion, text cleaning, appearance and
layout cleaners, custom status cleaning, media MIME and image-size readers,
audio duration and anti-spoof checks, media upload caps and download/range
headers, mail templates and Turnstile form verification.
A local mock Brevo server checks the send payload, accepted, rejected and
unanswered requests, and the `mail_health` row. No live Brevo message is sent
by the tests.

From the repo root with the same `DATABASE_URL`:

- `npm run check:rust-migrations` makes Node read the Rust-migrated database
  and checks equal checksums and zero new migrations.
- `npm run check:rust-account` starts the Node and Rust servers on one
  database and compares `/api/config` for default, custom and scheme-less
  origin settings, plus `/api/me` for a live session and a signed-out request.
  It also compares login success (JSON, cookie attributes, session `/api/me`),
  wrong password, logout (JSON, cleared cookie, signed-out `/api/me`) and the
  2FA start, wrong code and TOTP completion flow. It compares `/api/names/policy`,
  username-only sign-up with its default server and session, email sign-up in
  debug mode with wrong-code, resend and old-code verification paths, forgot
  and reset password with session and recovery-code clearing, and
  recovery-code sign-in with a wrong code, single use and TOTP still on.
  It also compares the signed-out and signed-in account security routes,
  two-factor setup/enable/disable shape and database state, email change with
  resend and verification, password change and session cleanup, account
  recovery-code replacement, device session listing, usage limits, onboarding
  dismiss, invite-shared, profile edits (including non-string display names,
  JavaScript number coercion, U+0085, malformed and non-JSON bodies), background
  cleanup, appearance saves, server-layout responses and media uploads, ranges,
  chosen binary media headers, duplicate query values, file headers,
  channel/DM/guild permissions and R2 row answers. Sign-up bodies with different generated
  values are compared after removing
  ids, usernames, tags and colors, with database state checked separately.
  CI runs both checks after the Rust tests.

See `docs/RUST_REWRITE_PLAN.md` for the full phases and test gates.
