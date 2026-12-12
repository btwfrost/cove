# Contributing to Cove

Cove is MIT-licensed. Bug reports, fixes, documentation and small features are
welcome. By contributing, you agree that your change can be released under the
same MIT licence.

## Set up a development copy

You need Node 22 and Postgres 15.

```sh
git clone https://github.com/btwfrost/cove.git
cd cove
npm ci
cp .env.example .env
```

Set `DATABASE_URL` in `.env` to a **test** database. Set `HOST=127.0.0.1`,
leave `SITE_ORIGIN` empty, and leave the optional services empty. The app
creates its tables on first boot.

```sh
npm run dev
```

Open <http://127.0.0.1:5199>. The Vite server proxies `/api` and `/ws` to the
Node server on port 8787.

To try the app with demo accounts:

```sh
npm run seed
```

The demo accounts are `demo1` and `demo2`, both with password
`cove-demo-123`. Never run the seed on a public database.

## Checks

Run the smallest check that covers your change. Before a pull request, run:

```sh
npm run typecheck
npm run build
npm run check:regressions
npm run check:health
```

The full smoke and security suites need a separate test database. They create
and remove data:

```sh
npm run smoke
npm run check:security
```

CI runs typecheck, build, the first-load budget, the smoke suite, the security
checks, the regression checks, a desktop parse check and a README link check.

## Code style

- The web app is TypeScript and React in `src/`.
- The server is modern ESM in `server/`.
- Keep files small and follow the existing patterns. Do not add a dependency
  for a small task.
- Use plain, short messages in the interface. The project aims to be easy to
  read.
- Add a line to `CHANGELOG.md` for a user-visible change.
- Do not commit `.env`, keys, tokens, database dumps or private notes.

## Pull requests

- Keep one change per pull request, and say why it is needed.
- Include the checks you ran and anything you could not test.
- A UI change should include a screenshot or a short description of the
  screens and sizes you checked.
- The owner reads every pull request but does not merge every one. The live
  instance stays on one known state.

## Security

Do not open a public issue for a security problem. Follow
[`SECURITY.md`](SECURITY.md) and send the report privately.

## Self-hosting

The self-hosting guide is [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md). If a
step is wrong or missing, a documentation fix is welcome.
