# Cove Rust workspace

Status: **Phase 1 in progress**. This workspace is real Rust code for Cove, but
it does not replace the live Node server yet. Login, writes, messages, calls
and the rest of the API still live in Node.

## Crates

- `crates/cove-protocol` — shared `serde` JSON types for the status, config
  and signed-in account routes, with the same camelCase field names as the
  live API (not the full contract).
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
desktop update flag.

From the repo root with the same `DATABASE_URL`:

- `npm run check:rust-migrations` makes Node read the Rust-migrated database
  and checks equal checksums and zero new migrations.
- `npm run check:rust-account` starts the Node and Rust servers on one
  database and compares `/api/config` for default, custom and scheme-less
  origin settings, plus `/api/me` for a live session and a signed-out request.
  CI runs both checks after the Rust tests.

See `docs/RUST_REWRITE_PLAN.md` for the full phases and test gates.
