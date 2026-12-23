# Cove Rust workspace

Status: **Phase 1 started**. This workspace is real Rust code for Cove, but it
does not replace the live Node server yet.

## Crates

- `crates/cove-protocol` — shared `serde` JSON types for the Phase 0 routes,
  with the same camelCase field names as the live API (not the full contract).
- `crates/cove-db` — embeds the shared SQL files from `server/migrations` and
  applies them with the same `schema_migrations` table, SHA-256 checksums and
  advisory lock as the Node server.
- `crates/cove-server` — `axum` HTTP service with:
  - `GET /api/status`
  - `GET /api/health`
  - `GET /api/push/key`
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
`VAPID_PUBLIC_KEY` and `FLY_REGION`. A `DATABASE_URL` that cannot be parsed
reports `database: "down"` and `ok: false` in state tests, and the binary stops
at startup instead of serving with a bad URL. It defaults to `127.0.0.1:8787`.
The Node server stays on that port in normal use, so pick another port when
running the Rust preview next to it.

The migration test uses `DATABASE_URL` when it is set. On a fresh database it
applies all 13 shared migrations and checks that a second run applies none.
It also checks the baseline checksum against Node's value, rejects a changed
already-applied migration and backfills an empty checksum. Without
`DATABASE_URL` the test is skipped.

After `cargo test`, run `npm run check:rust-migrations` from the repo root with
the same `DATABASE_URL` to have Node's migration runner read the Rust-migrated
database. It checks equal checksums and confirms Node applies nothing new. CI
runs this after the Rust tests.

See `docs/RUST_REWRITE_PLAN.md` for the full phases and test gates.
