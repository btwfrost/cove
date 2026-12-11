# Cove

**Cove is an open source chat platform with fast voice.** Servers, channels, reactions, presence and peer-to-peer voice rooms, in one small web app. All of the code is open source under the MIT licence: the server, the web app, the deploy files and the smoke tests. Use it, change it, host it for your community, or run it as a paid service.

Live example: **<https://covevoice.com>**

![Cove chat](docs/app.png)

## Open source

- **Licence:** MIT (see [LICENSE](LICENSE)). Keep the copyright notice and you can use, change and sell the code.
- **Everything is public:** `server/`, `src/`, `deploy/`, `scripts/`, plus `Dockerfile` and `fly.toml`. There is no closed part and no paid tier of the code.
- **Take part:** open an issue or a pull request at <https://github.com/btwfrost/cove>. Ideas, bug reports and translations are welcome.
- **Run your own:** one small server and free tiers keep the whole thing under $10 a month. Steps are below.
- **Brand:** the licence covers the code, not the Cove name or logo. Pick your own name and logo if you launch your own service.
- **No domain is hardcoded:** set `SITE_ORIGIN` to your own origin and invite links, cookies and the origin check follow it.

## Run it

```bash
cd cove
npm install
cp .env.example .env    # then paste DATABASE_URL from your Neon project
npm run seed            # optional demo: demo1 / demo2, password cove-demo-123
npm run dev
```

Open <http://127.0.0.1:5199>. The API and the WebSocket run on 8787; the dev server proxies `/api` and `/ws` to it.

```bash
npm run build     # typecheck + production bundle
npm start         # serve dist/ + API + WebSocket on one port
npm run smoke     # API, realtime, voice switching and security checks
npm run icons     # re-render the brand PNGs from brand/*.svg
```

## Features

- Servers with invite codes, owner/admin roles, rename, colour, delete.
- Text channels: live messages, edit, delete, reactions, unread badges, typing indicator, markdown, links, `@name`, `#channel`.
- Voice rooms: one click to join, mute, deafen, leave, live speaking rings, participant list, 8 people per room.
- Presence: online, away, do not disturb, invisible.
- Ctrl K quick switch, member list, phone and small-screen layout.
- Error boundaries: a broken view shows a retry card instead of a blank page.

## Voice cost: $0 to $5 a month

Voice is **peer to peer over WebRTC**. The server only passes small setup messages (offers, answers, ICE). Audio never goes through it, so there is no per-minute bill and the delay is one hop, not two.

| Item | Cost |
| --- | --- |
| Voice minutes | **$0** — no provider, no meter |
| One small server for chat and voice setup (Fly.io at 512 MB, or a $5 VPS) | **~$3–5 / month** |
| Domain | ~$10–12 / year |
| **Total** | **under $10 / month** |

A room holds 8 people because each browser sends its audio to the other seven. That is also why it stays fast — no server in the middle.

### Voice services, cheapest first

| Option | Price | What it gives you | Link |
| --- | --- | --- | --- |
| **coturn on your own $5 VPS** | **$0 extra** | Relay for strict networks. Works with this app as it is. | <https://github.com/coturn/coturn> |
| **Cloudflare Realtime TURN** | **$0** for the first 1,000 GB a month, then $0.05/GB | Managed relay, many regions | <https://developers.cloudflare.com/realtime/turn/> |
| **Cloudflare Realtime SFU** | $0 for the first 1,000 GB a month, then $0.05/GB | Rooms larger than 8 people | <https://developers.cloudflare.com/realtime/sfu/> |
| **LiveKit Cloud (free plan)** | $0, 5,000 voice minutes and 100 concurrent connections a month, no card | Managed SFU, bigger rooms, screen share | <https://livekit.com/pricing> |
| **Agora** | 10,000 free minutes a month, then $0.99 per 1,000 audio minutes | Managed voice SDK | <https://www.agora.io/en/pricing/agora-rtc/> |
| **Daily** | 10,000 free participant minutes a month, then $0.00099/min (audio) | Managed voice and video | <https://www.daily.co/pricing/webrtc-infrastructure/> |
| **Metered TURN** | 500 MB free, then plans from $99/month | Managed TURN only | <https://www.metered.ca/pricing> |

The cheapest path that covers the $10 budget: keep peer voice, run **coturn** on the same small server ($0 extra). If you would rather not run it yourself, Cloudflare's TURN is free at this size. Move to LiveKit's free plan only when a room needs more than 8 people.

`/api/rtc-config` is wired for both. When `CF_TURN_KEY_ID` and `CF_TURN_KEY_API_TOKEN` are set it mints short-lived Cloudflare credentials, caches them for an hour, and hands them to signed-in browsers. If Cloudflare cannot be reached it falls back to your coturn values, and with neither set it returns STUN only. So you can start peer to peer, add Cloudflare's free relay by pasting two values, and add your own coturn later without touching the client.

## Server setup, step by step

Tested on Ubuntu 24.04 with a public IPv4 address.

### 1. Base system

```bash
sudo adduser --system --group --home /opt/cove cove
sudo mkdir -p /var/lib/cove && sudo chown cove:cove /var/lib/cove
sudo apt update && sudo apt install -y nginx git curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

Firewall: allow 22, 80, 443 and the voice ports. Keep 8787 closed to the world.

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw allow 3478/udp
sudo ufw allow 3478/tcp
sudo ufw allow 49160:49200/udp
sudo ufw allow 5349/tcp
sudo ufw enable
```

### 2. Install Cove

```bash
sudo -u cove git clone <your repo> /opt/cove
cd /opt/cove && sudo -u cove npm ci && sudo -u cove npm run build
```

Create `/opt/cove/.env` from `.env.example` and set at least:

```ini
COVE_PORT=8787
HOST=127.0.0.1
ALLOW_SIGNUP=true
TRUST_PROXY=true
SITE_ORIGIN=https://covevoice.com
DATABASE_URL=postgresql://user:pass@ep-xxxx-pooler.eu-west-2.aws.neon.tech/cove?sslmode=verify-full
```

`DATABASE_URL` comes from the Neon dashboard (**Connect** → copy the **pooled** string). Cove creates its tables on first boot, so there is no migration step. Use the pooled host for the server: it keeps the connection count low when the compute wakes up.

Copy `deploy/cove.service` to `/etc/systemd/system/`, then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cove
sudo systemctl status cove
journalctl -u cove -f
```

Test the API from the box: `curl http://127.0.0.1:8787/api/health` must answer `{"ok":true,...}`.

### 3. HTTPS and the WebSocket proxy

Copy `deploy/nginx-cove.conf` to `/etc/nginx/sites-available/cove`, replace `chat.example.com` with your domain, link it, get a certificate, reload:

```bash
sudo ln -s /etc/nginx/sites-available/cove /etc/nginx/sites-enabled/cove
sudo nginx -t && sudo systemctl reload nginx
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d covevoice.com -d www.covevoice.com
```

The `Upgrade` and `Connection` headers in that file are what keep chat and voice state live. Without them the page loads but nothing updates.

### 4. Voice: nothing else is needed to start

1. Open `https://covevoice.com` in two browsers.
2. Sign in as two different accounts.
3. Join the same voice room. You should hear each other in under a second, and the speaking ring should light up.

The browser asks for the microphone once. On mobile, allow it in the browser settings too; iOS Safari needs HTTPS for the mic, which is why step 3 comes before this one.

### 5. TURN, for strict networks

If two people connect but hear silence, a network is blocking the direct path. Add a relay:

```bash
sudo apt install -y coturn
sudo cp deploy/turnserver.conf /etc/turnserver.conf
sudo nano /etc/turnserver.conf     # external-ip, realm, and a long user password
```

In `/etc/default/coturn` set `TURNSERVER_ENABLED=1`, then:

```bash
sudo systemctl enable --now coturn
sudo systemctl status coturn
```

Point the domain at the box (`turn.covevoice.com`), issue a certificate with certbot, then set in `/opt/cove/.env`:

```ini
TURN_URLS=turn:covevoice.com:3478?transport=udp,turn:covevoice.com:3478?transport=tcp
TURN_USERNAME=cove-turn
TURN_PASSWORD=<the same long password as in turnserver.conf>
```

Restart Cove (`sudo systemctl restart cove`). Signed-in browsers now fetch these from `/api/rtc-config` — no rebuild needed.

Check the relay with the trickle-ice page: <https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/>.

### 5b. Cloudflare TURN, the free relay (no server to run)

Skip coturn and let Cloudflare relay. The first 1,000 GB each month is free, which is far more than a small community uses.

1. In the Cloudflare dashboard open **Realtime → TURN Server** and create a key. Copy the **key ID** and the **API token** (the token is shown once).
2. Put both in `/opt/cove/.env`:

```ini
CF_TURN_KEY_ID=<key id>
CF_TURN_KEY_API_TOKEN=<api token>
```

3. Restart Cove. `/api/rtc-config` now returns Cloudflare's `stun:` and `turn:`/`turns:` servers with a credential that expires after 24 hours (`CF_TURN_TTL` to change it), and checks with `GET /api/rtc-config` after signing in show `"provider":"cloudflare"`.

Credentials are minted on the server, so the API token never reaches a browser. If the call fails the client still gets your coturn fallback, or STUN only.

### 5c. Turnstile, the bot check on sign-up

1. In the Cloudflare dashboard open **Turnstile → Add site**. Add your domain (for example `covevoice.com`) and pick the **Managed** widget.
2. Copy the site key and the secret key into `/opt/cove/.env`:

```ini
TURNSTILE_SITE_KEY=<site key>
TURNSTILE_SECRET_KEY=<secret key>
SITE_ORIGIN=https://covevoice.com
```

3. Rebuild (`npm run build`) and restart. The sign-up form now shows the widget, and the server refuses any account request without a valid token.

Leave both keys empty and the check is skipped, which is what local development does. Keys set in production but a missing `SITE_ORIGIN` will make the widget's hostname check fail, so set both together.

### 6. Backups

Neon keeps a 6-hour restore window on the free plan, so a bad deploy is one click away from being undone (dashboard → **Branches** → **Restore**). For a copy you own, dump the database weekly:

```bash
pg_dump "$DATABASE_URL" -Fc -f cove-$(date +%F).dump
```

`pg_restore -d "$DATABASE_URL" --clean cove-2026-12-10.dump` puts it back. Keep a few dumps off the server.

### 7. Updating

```bash
cd /opt/cove && sudo -u cove git pull && sudo -u cove npm ci && sudo -u cove npm run build
sudo systemctl restart cove
```

## Deploy: Fly.io + Neon (what covevoice.com runs on)

One Fly app serves the whole thing: the built site, the API and the WebSocket. One origin means first-party cookies and no CORS. Fly's proxy ends TLS, so the app gets `TRUST_PROXY=true` and still sends HSTS and `Secure` cookies.

| Piece | Where | Cost |
| --- | --- | --- |
| Site, API, WebSocket, voice signalling | one Fly machine, 1 shared CPU, 512 MB | **~$3 / month** |
| Database | Neon Postgres, free plan | **$0** up to 0.5 GB |
| Bot check, TURN relay | Cloudflare free tier | **$0** |
| Domain | Cloudflare Registrar | ~$10 / year |

`Dockerfile`, `.dockerignore` and `fly.toml` are in the repo. The image builds the client, then runs `server/index.mjs` as the `node` user.

1. Install flyctl and sign in: `fly auth signup` or `fly auth login`.
2. Create the app and give it its secrets once:

```bash
fly apps create covevoice          # any free name; edit `app` in fly.toml to match
fly secrets set \
  DATABASE_URL='postgresql://…-pooler.eu-west-2.aws.neon.tech/cove?sslmode=verify-full' \
  SITE_ORIGIN='https://covevoice.com' \
  TURNSTILE_SITE_KEY='…' \
  TURNSTILE_SECRET_KEY='…'
```

Add `CF_TURN_KEY_ID` and `CF_TURN_KEY_API_TOKEN` too when you have them. Secrets are encrypted and never enter the image.

3. Deploy: `fly deploy` (add `--remote-only` to build on Fly instead of a local Docker).
4. Point the domain at it:

```bash
fly ips list                                  # note the v4 and v6 addresses
fly certs add covevoice.com                   # fly certs show covevoice.com to watch it
```

Then add the A and AAAA records it prints at your DNS host. With Cloudflare, set them to **DNS only** (grey cloud) until the certificate shows `Issued`, then you can turn the orange cloud on if you want Cloudflare's cache and DDoS filter in front.

5. Visit `https://covevoice.com`. Sign-up now shows the Turnstile widget, because the keys are set.

Updating is one command from the repo: `fly deploy`. Logs: `fly logs`. Machine size and region live in `fly.toml` (`primary_region = "lhr"` keeps the app next to the Neon database in London).

### Prefer a plain VPS or Pages?

Steps 1–7 above still work for a VPS with nginx and coturn. For a split setup with the site on Cloudflare Pages, `deploy/pages/_worker.js` forwards `/api` and `/ws` to the API host; set `API_ORIGIN` in the Pages project and deploy with `wrangler pages deploy dist`. Without `API_ORIGIN` the site still loads and API calls answer a clear 503.

## Security

What is on by default:

- Passwords: bcrypt, cost 12, 8–200 characters. Login always runs one hash compare, so response time does not reveal which usernames exist.
- Sessions: 32 random bytes in an `HttpOnly`, `SameSite=Lax` cookie, `Secure` behind TLS, 30-day expiry enforced in SQL, expired rows purged hourly.
- CSRF: state-changing API calls must come from the site's own origin; anything else gets `403`.
- WebSocket handshake checks `Origin`, so another site cannot open a socket with your cookie.
- CSP, HSTS (behind TLS), `X-Frame-Options: DENY`, `nosniff`, restrictive `Permissions-Policy`, no `X-Powered-By`.
- Rate limits: 25 logins per IP per 10 minutes, 10 sign-ups per IP per hour, 12 messages per 10 seconds, plus typing and reaction limits.
- Sign-up can require a Cloudflare Turnstile token; the server verifies it with the secret key, and the token check cannot be pointed at another host when `NODE_ENV=production`.
- Every SQL statement is parameterised; message bodies are capped at 4,000 characters and request bodies at 96 KB; errors return a short message with no stack trace.
- Servers are invite-only. Voice audio is never recorded or relayed by the server unless you add TURN, which relays encrypted media without storing it.

Worth doing next when the domain is live: put Cloudflare in front for DDoS and bot filtering, enable 2FA for the server's SSH, and take the nightly database backup off the box.

## Limits worth knowing

- 8 people per voice room (mesh design).
- No file or image uploads yet.
- No direct messages yet; the unit is the server.
- Invites do not expire; delete the server to revoke them.

## License

MIT — see [LICENSE](LICENSE). Use it, change it, host it, sell hosting for it. The name and logo are not covered if you launch your own: pick your own brand.

## Layout

```
server/     express API, WebSocket hub, Postgres, voice rooms
src/lib/    api client, store, socket, WebRTC engine, message rendering
src/components/  auth, rail, sidebar, chat, voice stage, modals, error boundary
brand/      logo, app icon and social card sources (SVG)
deploy/     systemd unit, nginx site, coturn config
scripts/    dev runner, demo seed, icon renderer, smoke test
```
