// Throwaway: a real voice call, one browser through London, one through Virginia.
import pg from 'pg';
import { chromium } from 'playwright-core';
import { randomBytes, randomUUID } from 'node:crypto';

const LONDON = 'http://127.0.0.1:8901';
const VIRGINIA = 'http://localhost:8902';
const tag = randomUUID().slice(0, 6);

const db = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  ssl: /neon\.tech/.test(process.env.DATABASE_URL ?? '') ? { rejectUnauthorized: false } : undefined,
});
await db.connect();
const now = Date.now();
const guildId = `vx-g-${tag}`;
const textId = `vx-t-${tag}`;
const voiceId = `vx-v-${tag}`;
const aId = `vx-a-${tag}`;
const bId = `vx-b-${tag}`;
const aToken = randomBytes(32).toString('base64url');
const bToken = randomBytes(32).toString('base64url');

await db.query(
  `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, created_at)
   VALUES ($1,$2,'Ada',$3,'#3ee0bb','0001',$4), ($5,$6,'Ben',$3,'#5865f2','0002',$4)`,
  [aId, `vx_ada_${tag}`, 'x', now, bId, `vx_ben_${tag}`],
);
await db.query(
  `INSERT INTO sessions (token, user_id, created_at) VALUES ($1,$2,$3), ($4,$5,$3)`,
  [aToken, aId, now, bToken, bId],
);
await db.query(
  `INSERT INTO guilds (id, name, icon_color, owner_id, created_at) VALUES ($1,'Voice test','#3ee0bb',$2,$3)`,
  [guildId, aId, now],
);
await db.query(
  `INSERT INTO channels (id, guild_id, name, type, position, created_at)
   VALUES ($1,$2,'general','text',0,$4), ($3,$2,'Lounge','voice',1,$4)`,
  [textId, guildId, voiceId, now],
);
await db.query(
  `INSERT INTO guild_members (guild_id, user_id, role, joined_at)
   VALUES ($1,$2,'owner',$4), ($1,$3,'member',$4)`,
  [guildId, aId, bId, now],
);
await db.close();

const browser = await chromium.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true,
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
  ],
});

const hook = () => {
  window.__pcs = [];
  const Orig = window.RTCPeerConnection;
  window.RTCPeerConnection = function (...args) {
    const pc = new Orig(...args);
    window.__pcs.push(pc);
    return pc;
  };
  window.RTCPeerConnection.prototype = Orig.prototype;
};

async function side(label, base, token, host) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  await ctx.addInitScript(hook);
  await ctx.grantPermissions(['microphone'], { origin: base });
  await ctx.addCookies([{ name: 'cove_session', value: token, domain: host, path: '/' }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
  page.on('pageerror', (e) => errors.push('pageerror ' + e.message.slice(0, 160)));
  await page.goto(`${base}/g/${guildId}/${voiceId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3500);
  const region = await page.evaluate(async (b) => (await (await fetch(b + '/api/status')).json()).regionName, base);
  const join = page.getByRole('button', { name: /Join voice|Join Voice/i }).first();
  const hasJoin = await join.count();
  if (hasJoin) await join.click().catch(() => {});
  return { label, ctx, page, errors, region, hasJoin, base };
}

const a = await side('london', LONDON, aToken, '127.0.0.1');
const b = await side('virginia', VIRGINIA, bToken, 'localhost');
await a.page.waitForTimeout(4000);

async function snapshot(side) {
  return side.page.evaluate(async () => {
    const pcs = window.__pcs ?? [];
    const out = [];
    for (const pc of pcs) {
      const stats = await pc.getStats();
      let inBytes = 0;
      let outBytes = 0;
      stats.forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'audio') inBytes += r.bytesReceived ?? 0;
        if (r.type === 'outbound-rtp' && r.kind === 'audio') outBytes += r.bytesSent ?? 0;
      });
      out.push({ state: pc.connectionState, inBytes, outBytes });
    }
    const text = document.body.innerText;
    return {
      connections: out,
      seesAda: text.includes('Ada'),
      seesBen: text.includes('Ben'),
      inRoom: /Leave/.test(text),
      error: document.querySelector('.text-rose-200')?.textContent ?? null,
    };
  });
}

const first = { london: await snapshot(a), virginia: await snapshot(b) };
await a.page.waitForTimeout(3000);
const second = { london: await snapshot(a), virginia: await snapshot(b) };

await a.page.screenshot({ path: 'docs/voice-cross-london.png' });
await b.page.screenshot({ path: 'docs/voice-cross-virginia.png' });

console.log(JSON.stringify({
  guild: guildId,
  voice: voiceId,
  londonRegion: a.region,
  virginiaRegion: b.region,
  joinButton: { london: a.hasJoin, virginia: b.hasJoin },
  first,
  second,
  errors: { london: a.errors.slice(0, 3), virginia: b.errors.slice(0, 3) },
}, null, 2));

await browser.close();
await db.end().catch(() => {});
process.exit(0);
