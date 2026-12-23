# Cove Rust workspace

Status: **Phase 1 in progress**. This workspace is real Rust code for Cove, but
it does not replace the live Node server yet. The basic password login, second
factor and logout routes are ported; sign-up, password recovery, account
writes, messages, calls, realtime sockets and the rest of the API still live
in Node. The web app and Windows `.exe` are still TypeScript/Electron.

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
  - PostgreSQL check and startup migrations when `DATABASE_URL` is set.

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
`TURNSTILE_SECRET_KEY`, `TURNSTILE_SITE_KEY`, `BREVO_API_KEY`, `MAIL_FROM`,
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
address, old desktop refusal, logout and missing-database answers. Unit tests
cover TOTP RFC vectors, password truncation, secure-cookie trust and Turnstile
form verification against a local mock server.

From the repo root with the same `DATABASE_URL`:

- `npm run check:rust-migrations` makes Node read the Rust-migrated database
  and checks equal checksums and zero new migrations.
- `npm run check:rust-account` starts the Node and Rust servers on one
  database and compares `/api/config` for default, custom and scheme-less
  origin settings, plus `/api/me` for a live session and a signed-out request.
  It also compares login success (JSON, cookie attributes, session `/api/me`),
  wrong password, logout (JSON, cleared cookie, signed-out `/api/me`) and the
  2FA start, wrong code and TOTP completion flow.
  CI runs both checks after the Rust tests.

See `docs/RUST_REWRITE_PLAN.md` for the full phases and test gates.
