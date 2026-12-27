# Self-hosting Cove

Cove is MIT-licensed. You can run it for your own group, on your own domain,
with your own database. This guide covers the three common paths:

1. **Docker Compose** — the shortest path. One command starts Postgres and Cove.
2. **Manual install** — Node 22, Postgres 15, systemd and nginx.
3. **Fly.io** — the same setup the official instance uses.

The code does not need a paid service. By default voice is peer to peer, so a
small machine is enough for a small group. You need a host that keeps a
WebSocket open and a Postgres database.

## What you need

- A Linux server or a computer with Docker Desktop. One CPU core and 1 GB of
  memory is enough for a small group.
- Postgres 15 or newer. The Docker path starts one for you.
- A domain name for a public instance, with TLS. The app sets `Secure` cookies
  and HSTS only when it sees HTTPS.
- Optional: a TURN server for voice on strict networks, Brevo for email
  sign-up and password reset, Cloudflare Turnstile for the sign-up bot check,
  and a Giphy key for GIF search.

The app applies its numbered SQL migrations from `server/migrations/` on
boot, inside a Postgres advisory lock, and records them in
`schema_migrations`. There is no separate migration command. Take a backup
before you upgrade.

## Quick start with Docker Compose

### 1. Get the code

```sh
git clone https://github.com/btwfrost/cove.git
cd cove
```

### 2. Make the environment file

```sh
cp .env.example .env
```

Edit `.env` and set at least these values:

```dotenv
POSTGRES_PASSWORD=use-a-long-url-safe-password
SITE_ORIGIN=http://localhost:8787
OPERATOR_USERNAME=yourname
OPERATOR_NAME=Your Name
SUPPORT_EMAIL=support@example.org
```

- `POSTGRES_PASSWORD` is the password for the Postgres container. Use letters
  and numbers only, or percent-encode it in a URL. Change it before the first
  start.
- `SITE_ORIGIN` is the exact public address, with no trailing slash. For a
  local test, use `http://localhost:8787`. For a public site, use
  `https://chat.example.org`.
- `OPERATOR_USERNAME` is the account that can open `/admin` and read reports
  and contact messages. Pick a normal name; `admin`, `owner`, `support` and
  `cove` are reserved. Keep this value after you create the account.
- `OPERATOR_NAME` is the public name of the person who runs the instance. The
  contact and legal pages show it as the data controller. Use your own name or
  the name of your group.
- `SUPPORT_EMAIL` is the address on the contact and legal pages. Use an address
  you really read. If you leave it empty, the default is
  `support@<the host in SITE_ORIGIN>`.
- `COVE_ANALYTICS` is off on a self-hosted copy: the app shell, server pages and
  content security policy do not load the official Umami counter. Set
  `COVE_ANALYTICS=on` only if you want that counter on your copy.

Leave `APP_BIND=0.0.0.0` when the container is the public listener. Set it to
`127.0.0.1` when nginx or Caddy is in front.

### 3. Start it

```sh
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:8787/api/health
```

The health answer is `{"ok":true,...}`. If the app is not healthy, read the
logs:

```sh
docker compose logs -f app
```

### 4. Create the operator account

The password is read from stdin, so it does not appear in the command line or
the shell history.

```sh
read -rsp "Operator password: " COVE_OPERATOR_PASSWORD; echo
printf '%s\n' "$COVE_OPERATOR_PASSWORD" | docker compose exec -T app node scripts/create-operator.mjs
unset COVE_OPERATOR_PASSWORD
```

Use 12 to 200 characters. The script creates only the account. The first
sign-in creates the operator's server, a `#general` channel and a voice lounge.

Open `http://localhost:8787` and sign in with `OPERATOR_USERNAME` and that
password.

### 5. Before you invite people

- Set `SITE_ORIGIN` to the address people will use. The pages use it for
  canonical links, share cards and email links.
- Set `OPERATOR_NAME` and `SUPPORT_EMAIL`. Do not leave users with the official
  address or the official operator name.
- Review the legal pages. The default text describes the official providers.
  Change it if your database, host, mail service or data location is different.
- Use your own name and logo, unless you have permission from the project
  owner. The MIT licence covers the code, not the Cove brand.
- Set `ALLOW_SIGNUP=false` after you make the accounts you need, if the
  instance is private.

### 6. Optional demo data

To try the app with two demo accounts, run this **on a test database only**:

```sh
docker compose exec app node scripts/seed.mjs
```

The demo accounts are `demo1` and `demo2`, both with password
`cove-demo-123`. Do not seed a public instance.

## Put it behind HTTPS

Do not expose the Node port directly on a public server. Put nginx or Caddy in
front, terminate TLS there, and keep the app on loopback.

Set these values in `.env`:

```dotenv
SITE_ORIGIN=https://chat.example.org
APP_BIND=127.0.0.1
TRUST_PROXY=true
COVE_TRUST_FORWARDED=on
```

Then recreate the app:

```sh
docker compose up -d
```

`TRUST_PROXY=true` makes the session cookie `Secure` and sends HSTS.
`COVE_TRUST_FORWARDED=on` makes rate limits use the visitor address from
`X-Forwarded-For`. Set it **only** when a proxy you control is the only way to
reach the app. If the app is directly reachable, leave it off; otherwise a
client can fake its address and get a fresh rate-limit bucket.

### nginx

The repository has a ready example at
[`deploy/nginx-cove.conf`](../deploy/nginx-cove.conf). Replace
`chat.example.com` with your domain, copy it to
`/etc/nginx/sites-available/cove`, link it into `sites-enabled`, and get a
certificate:

```sh
sudo cp deploy/nginx-cove.conf /etc/nginx/sites-available/cove
sudo ln -s /etc/nginx/sites-available/cove /etc/nginx/sites-enabled/cove
sudo sed -i 's/chat.example.com/chat.example.org/g' /etc/nginx/sites-available/cove
sudo certbot --nginx -d chat.example.org
sudo nginx -t
sudo systemctl reload nginx
```

The example forwards WebSocket upgrades and allows 12 MB request bodies, so
the 10 MB picture limit works.

### Caddy

Caddy handles WebSocket upgrades and certificates by itself:

```caddyfile
chat.example.org {
  reverse_proxy 127.0.0.1:8787
}
```

Set `APP_BIND=127.0.0.1`, `TRUST_PROXY=true` and
`COVE_TRUST_FORWARDED=on`, then reload Caddy.

## Manual install

Use this path if you do not want Docker. The commands below are for Debian or
Ubuntu; change the package commands for your distribution.

### 1. Install Node and Postgres

```sh
sudo apt update
sudo apt install -y postgresql nginx git curl certbot python3-certbot-nginx
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

Check that Node is version 22 or newer:

```sh
node --version
```

### 2. Make the database

```sh
sudo -u postgres psql
```

Inside `psql`:

```sql
CREATE USER cove WITH PASSWORD 'use-a-long-password';
CREATE DATABASE cove OWNER cove;
\q
```

### 3. Install Cove

```sh
sudo useradd --system --user-group --home /opt/cove --shell /usr/sbin/nologin cove
sudo mkdir -p /opt/cove
sudo chown -R cove:cove /opt/cove
sudo -u cove -H git clone https://github.com/btwfrost/cove.git /opt/cove
sudo -u cove -H mkdir -p /opt/cove/backups
cd /opt/cove
sudo -u cove -H npm ci
sudo -u cove -H cp .env.example .env
```

Edit `/opt/cove/.env`:

```dotenv
DATABASE_URL=postgres://cove:use-a-long-password@127.0.0.1:5432/cove
HOST=127.0.0.1
COVE_PORT=8787
SITE_ORIGIN=https://chat.example.org
TRUST_PROXY=true
COVE_TRUST_FORWARDED=on
OPERATOR_USERNAME=yourname
OPERATOR_NAME=Your Name
SUPPORT_EMAIL=support@chat.example.org
COVE_REGIONS=local
FLY_REGION=local
```

Build the web app and create the operator:

```sh
sudo -u cove -H npm run build
sudo -v
read -rsp "Operator password: " COVE_OPERATOR_PASSWORD; echo
printf '%s\n' "$COVE_OPERATOR_PASSWORD" | sudo -u cove -H npm run create-operator
unset COVE_OPERATOR_PASSWORD
```

### 4. Run it with systemd

```sh
sudo cp deploy/cove.service /etc/systemd/system/cove.service
sudo systemctl daemon-reload
sudo systemctl enable --now cove
sudo systemctl status cove
```

The unit runs as the `cove` user, sets `NODE_ENV=production`, and allows writes
only to `/opt/cove/backups`. If your Node binary is not `/usr/bin/node`, change
`ExecStart` in the unit.

Put nginx in front as shown above, then open `https://chat.example.org`.

## Fly.io

The repository includes [`fly.toml`](../fly.toml). Copy it, change `app` and
`primary_region`, and deploy your own app.

```sh
cp fly.toml fly.selfhost.toml
# edit app = "your-cove" and primary_region = "lhr"
fly apps create your-cove
fly postgres create --name your-cove-db
fly postgres attach your-cove-db -a your-cove
```

`fly postgres attach` sets the `DATABASE_URL` secret. Set the rest:

```sh
fly secrets set -a your-cove \
  SITE_ORIGIN=https://chat.example.org \
  OPERATOR_USERNAME=yourname \
  OPERATOR_NAME="Your Name" \
  SUPPORT_EMAIL=support@chat.example.org \
  COVE_REGIONS=lhr
```

Add `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, `BREVO_API_KEY`,
`MAIL_FROM`, `TURN_URLS`, `TURN_USERNAME` and `TURN_PASSWORD` only when you
use those services.

Deploy:

```sh
fly deploy -a your-cove
fly status -a your-cove
fly logs -a your-cove
```

Create the operator:

```sh
read -rsp "Operator password: " COVE_OPERATOR_PASSWORD; echo
printf '%s\n' "$COVE_OPERATOR_PASSWORD" | fly ssh console -a your-cove -C "node scripts/create-operator.mjs"
unset COVE_OPERATOR_PASSWORD
```

If your Fly CLI does not forward stdin, run the command from a checkout with
the database connection string from `fly postgres attach`:

```sh
DATABASE_URL='postgres://...' OPERATOR_USERNAME=yourname npm run create-operator
```

For a private Fly Postgres, open a local tunnel first:

```sh
fly proxy 5432 -a your-cove-db
```

Then use `postgres://...@127.0.0.1:5432/...` as `DATABASE_URL`.

Fly sets `FLY_REGION` on each machine. Set `COVE_REGIONS` to the regions you
actually run, for example `lhr` or `lhr,iad`. For one machine, one code is
enough.

### Neon

Paste the pooled Neon URL as `DATABASE_URL`. Cove changes only its hostname to
the direct endpoint so an idle app lets the free compute sleep. Set `DB_POOLER=1`
only when many serverless clients need the pooler. If a monitor keeps the
database awake, set `COVE_STATUS_LOG=1` to log the caller of `/api/status`, find
it, then unset the value.

## Voice and TURN

By default, voice is peer to peer. Most home and office networks connect
without a relay. Some offices, mobile carriers and VPNs block the direct path;
those calls need TURN.

Cove also has optional LiveKit SFU voice support, off by default. Most
self-hosted copies do not need it; see [`SFU_VOICE_PLAN.md`](SFU_VOICE_PLAN.md)
for the settings. If you turn it on, add the SFU provider to your legal pages.

### Cloudflare TURN

Create a TURN key in the Cloudflare dashboard under **Realtime → TURN Server**,
then set:

```dotenv
CF_TURN_KEY_ID=your-key-id
CF_TURN_KEY_API_TOKEN=your-api-token
CF_TURN_TTL=86400
```

Cove asks Cloudflare for a short-lived credential. The free tier is enough for
a small group.

### coturn

The repository has an example at
[`deploy/turnserver.conf`](../deploy/turnserver.conf). Replace the domain, the
public IP and the password, then open these ports:

- `3478` TCP and UDP
- `5349` TCP for `turns:`
- `49160` to `49200` UDP for the relay

Set the same credentials in `.env`:

```dotenv
TURN_URLS=turn:turn.example.org:3478?transport=udp,turn:turn.example.org:3478?transport=tcp,turns:turn.example.org:5349
TURN_USERNAME=cove-turn
TURN_PASSWORD=the-same-long-password
```

Restart the app after a change. Without TURN, voice still works on most
networks; it just cannot connect through a strict one.

## Email, bot check, push and media

All of these are optional. The app starts without them.

### Email

Without Brevo, sign-up uses a username and password only. There is no email
reset, but account recovery codes still work. With Brevo, new accounts must
verify their email.

```dotenv
BREVO_API_KEY=your-key
MAIL_FROM=no-reply@chat.example.org
MAIL_FROM_NAME=Your Cove
```

`MAIL_FROM` must be an active sender in Brevo, or on a domain that is
authenticated and verified in Brevo. Do not leave the default
`no-reply@covevoice.com` on your own instance.

For a local test without sending mail:

```dotenv
COVE_EMAIL_DEBUG=1
```

The code is printed in the server log. Never use this on a public instance.

### Cloudflare Turnstile

Turnstile adds a bot check to sign-up. Create a widget for your domain, then
set:

```dotenv
TURNSTILE_SITE_KEY=your-site-key
TURNSTILE_SECRET_KEY=your-secret-key
```

Leave both empty to turn the check off. A public instance should use it.

### Browser push

Generate a VAPID key pair:

```sh
npx web-push generate-vapid-keys
```

Set:

```dotenv
VAPID_PUBLIC_KEY=...
VAPID_PRIVATE_KEY=...
VAPID_SUBJECT=mailto:you@chat.example.org
```

Without these, push notices are off. The rest of the app works.

### Pictures and clips

Pictures and clips live in Postgres by default. To use Cloudflare R2 or another
S3-compatible bucket, set all four values:

```dotenv
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET=cove-media
```

For MinIO or another S3 host, also set `R2_ENDPOINT`. The bucket stays private;
Cove reads each picture after the same permission check.

Backups include the R2 objects that pictures and files point at. Without the
four `R2_*` values a backup with R2 media rows exits 1 and does not finish the
archive. Restore uploads those objects back to R2 when the same values are set,
or puts the bytes back into Postgres when they are not.

GIF search needs a free Giphy key:

```dotenv
GIF_API_KEY=...
```

Without it, the GIF panel says it is off. A direct GIF link still works.

## Backups

The backup script writes every table to one gzipped line-per-row file. It
includes pictures stored in Postgres and copies R2 media objects into the same
file, so the file can be large. A backup with R2 media rows needs the `R2_*`
variables; without them it exits 1 and leaves no finished archive.

With Docker:

```sh
docker compose exec app node scripts/backup.mjs
docker compose exec app node scripts/backup-rotate.mjs
mkdir -p backups
docker compose cp app:/app/backups/. ./backups/
```

The `cove-backups` volume keeps the files. Copy them somewhere else as well; a
volume on the same disk is not a backup.

Manual install:

```sh
sudo -u cove -H npm run backup
sudo -u cove -H npm run backup:rotate
```

`backup-rotate` keeps the newest seven files by default. Set `KEEP=14` to keep
more. Test a restore on a separate database before you need it.

## Upgrade

Take a backup first. Database changes are numbered SQL files in
`server/migrations/`. On boot the app applies every missing file in order,
inside a Postgres advisory lock, and records the version in
`schema_migrations`. Several machines can start at once and each migration
runs once. A normal upgrade needs no separate migration command; if a
migration fails, its transaction rolls back and the app stops with the file
name in the log. To add a schema change, add a new numbered file such as
`0003_example.sql`; do not edit a file that has already run in production.

Docker:

```sh
git pull
docker compose up -d --build
docker compose logs -f app
```

Manual:

```sh
sudo -u cove -H git pull
sudo -u cove -H npm ci
sudo -u cove -H npm run build
sudo systemctl restart cove
```

If a release changes a table in a way that needs a manual step, the changelog
will say so.

## Security checklist

- Change `POSTGRES_PASSWORD` before the first start. Do not publish the
  database port.
- Set `OPERATOR_USERNAME` before you create the operator. Keep it set; it is
  how `/admin` knows who the operator is.
- Set `OPERATOR_NAME` and `SUPPORT_EMAIL` to your own details. Review the legal
  pages if your providers or data location differ from the official instance.
- Use HTTPS. Set `SITE_ORIGIN` to the exact public address.
- Set `TRUST_PROXY=true` behind a TLS proxy. Set `COVE_TRUST_FORWARDED=on` only
  when that proxy is the only way to reach the app.
- Set `ALLOW_SIGNUP=false` after you make the accounts you need, if the
  instance is private.
- Use Turnstile on a public instance.
- Use a long, unique TURN password, and open only the ports you need.
- Take backups and copy them off the server.
- Keep Node and the dependencies current. Run `npm ci` after a pull.
- Read [`SECURITY.md`](../SECURITY.md) before you report a problem.

## Troubleshooting

**`DATABASE_URL is not set`** — copy `.env.example` to `.env`. With Compose,
set `POSTGRES_PASSWORD`; Compose builds the URL for you.

**`password authentication failed`** — the password in `DATABASE_URL` does not
match the database. For a fresh Compose database, `docker compose down -v`
deletes the data and starts again. Do not use `-v` on a database you want to
keep.

**The page loads but the socket fails** — the proxy is not forwarding the
WebSocket upgrade. Use the nginx example, or Caddy. Keep
`proxy_read_timeout` at one hour.

**A picture upload returns 413** — the proxy body limit is too small. The nginx
example uses `client_max_body_size 12m`.

**Sign-in works, then the session drops** — `SITE_ORIGIN` does not match the
address in the browser, or `TRUST_PROXY` is wrong. Use the exact scheme, host
and port.

**Voice connects on one network but not another** — add TURN. Check the relay
ports and the username and password.

**Email does not arrive** — check `MAIL_FROM` is an active sender or on an
authenticated domain in Brevo, `BREVO_API_KEY` is set, and the log has no
`[mail]` error. For a local test, set `COVE_EMAIL_DEBUG=1`.

**The operator cannot open `/admin`** — `OPERATOR_USERNAME` does not match the
account name. Check it in `.env`, restart, and sign in again.

**The status page shows the wrong places** — set `COVE_REGIONS` to the places
you run. For one machine, use `local` and set `FLY_REGION=local`; on Fly, Fly
sets `FLY_REGION` and you set `COVE_REGIONS`.

## Brand

The MIT licence covers the code. The Cove name and logo identify the official
instance at <https://covevoice.com>. A public self-hosted copy should use its
own name and logo unless you have permission. Do not present it as the
official service. Set `OPERATOR_NAME` and `SUPPORT_EMAIL`, and review the legal
pages, so users do not contact the official operator by mistake.

## More help

- [Operator account recovery](OPERATOR_RECOVERY.md)
- [Security policy](../SECURITY.md)
- [Contributing](../CONTRIBUTING.md)
- [Issues](https://github.com/btwfrost/cove/issues)
