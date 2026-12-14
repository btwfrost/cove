# Staging

Staging is a second, independent Cove at <https://cove-staging.fly.dev>. It
uses its own database and secrets. It never points at the production database,
the production bucket or the production domain.

## One-time setup

1. Make the Fly app and a database:

   ```bash
   fly apps create cove-staging
   fly postgres create --name cove-staging-db --region lhr
   fly postgres attach cove-staging-db --app cove-staging   # sets DATABASE_URL
   ```

   A Neon or Prisma Postgres database also works. Use a separate database for
   staging; never reuse the live one.

2. Set the secrets (the app refuses to start without a real `DATABASE_URL` and
   `SITE_ORIGIN`):

   ```bash
   fly secrets set -a cove-staging \
     SITE_ORIGIN=https://cove-staging.fly.dev \
     SUPPORT_EMAIL=support@covevoice.com \
     ALLOW_SIGNUP=true
   ```

   Mail is optional. Leave `MAILJET_API_KEY` and `MAILJET_SECRET_KEY` empty and
   set `COVE_EMAIL_DEBUG=1` to see verification codes in the log. Turnstile is
   optional too; leave `TURNSTILE_SECRET_KEY` empty on staging. For calls, set
   the same `TURN_URL`, `TURN_USERNAME` and `TURN_PASSWORD` as production, or
   staging falls back to peer-to-peer.

3. Add `FLY_API_TOKEN` as a repository secret with access to the
   `cove-staging` app. The **Deploy staging** workflow uses it.

4. Deploy:

   ```bash
   fly deploy --config fly.staging.toml
   ```

   or run **Deploy staging** from the Actions tab. The workflow is manual only.

## Try a release

1. Deploy staging from the branch or commit you want to test.
2. Open <https://cove-staging.fly.dev>, make two accounts in two browser
   profiles, start a direct call, and check the new behaviour.
3. Run the live canary against staging:

   ```bash
   CANARY_BASE=https://cove-staging.fly.dev npm run check:canary
   ```

4. If it looks right, merge to `main`. The normal CI and production deploy run
   from there.

## Keep it separate

- Never copy the production `DATABASE_URL`, `R2_*` keys, `TURN_PASSWORD` or
  mail keys into staging. A staging mistake must not touch real messages,
  pictures or addresses.
- Do not put staging in the sitemap. Its `SITE_ORIGIN` is the staging address,
  so the sitemap and cookies use that host.
- Staging may sleep. The first request after a quiet hour takes a few seconds.
- There is no automatic reset. Delete the database and attach a new one when
  the test data gets in the way.
