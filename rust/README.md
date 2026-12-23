# Cove Rust workspace

Status: **Phase 0 started**. This workspace is the first real Rust code for
Cove. It does not replace the live Node server yet.

## Crates

- `crates/cove-protocol` — shared `serde` JSON types for the Phase 0 routes,
  with the same camelCase field names as the live API (not the full contract).
- `crates/cove-server` — `axum` HTTP service with:
  - `GET /api/status`
  - `GET /api/health`
  - `GET /api/push/key`
  - PostgreSQL check when `DATABASE_URL` is set.

## Run

```sh
cd rust
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo run -p cove-server
```

`cove-server` reads `HOST`, `COVE_PORT` (or `PORT`), `DATABASE_URL`,
`VAPID_PUBLIC_KEY` and `FLY_REGION`. A `DATABASE_URL` that cannot be parsed
reports `database: "down"` and `ok: false`, not `not_configured`. It defaults
to `127.0.0.1:8787`.
The Node server stays on that port in normal use, so pick another port when
running the Rust preview next to it.

See `docs/RUST_REWRITE_PLAN.md` for the full phases and test gates.
