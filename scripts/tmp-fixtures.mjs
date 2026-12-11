// Throwaway: two users, one guild, one voice room, for the cross-region call test.
import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const tag = randomUUID().slice(0, 6);
const db = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  ssl: /neon\.tech/.test(process.env.DATABASE_URL ?? '') ? { rejectUnauthorized: false } : undefined,
});
await db.connect();
const now = Date.now();
const guildId = `vx-g-${tag}`;
const voiceId = `vx-v-${tag}`;
const textId = `vx-t-${tag}`;
const aId = `vx-a-${tag}`;
const bId = `vx-b-${tag}`;
const aToken = randomBytes(32).toString('base64url');
const bToken = randomBytes(32).toString('base64url');

await db.query(
  `INSERT INTO users (id, username, display_name, password_hash, avatar_color, tag, created_at)
   VALUES ($1,$2,'Ada','x','#3ee0bb','0001',$3), ($4,$5,'Ben','x','#5865f2','0002',$3)`,
  [aId, `vx_ada_${tag}`, now, bId, `vx_ben_${tag}`],
);
await db.query(`INSERT INTO sessions (token, user_id, created_at) VALUES ($1,$2,$3), ($4,$5,$3)`, [
  aToken, aId, now, bToken, bId,
]);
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
  `INSERT INTO guild_members (guild_id, user_id, role, joined_at) VALUES ($1,$2,'owner',$4), ($1,$3,'member',$4)`,
  [guildId, aId, bId, now],
);
await db.end();

writeFileSync('C:/Users/hello/AppData/Local/Temp/voice-fixture.json', JSON.stringify({ guildId, voiceId, textId, aToken, bToken, aId, bId, tag }));
console.log('fixtures ready', guildId, voiceId);
