import { all } from '../server/db.mjs';
import { channelAccess } from '../server/perms.mjs';

const members = await all(
  `SELECT m.user_id, c.id AS channel_id, c.guild_id
     FROM guild_members m
     JOIN channels c ON c.guild_id = m.guild_id AND c.type = 'text'
    LIMIT 1`,
);
if (!members.length) {
  console.log('no member with a text channel');
  process.exit(0);
}
const { user_id: userId, channel_id: channelId, guild_id: guildId } = members[0];
const rounds = 400;
const started = process.hrtime.bigint();
for (let i = 0; i < rounds; i += 1) {
  await channelAccess(channelId, guildId, userId, 'sendMessages');
}
const ms = Number(process.hrtime.bigint() - started) / 1e6;
console.log(JSON.stringify({ rounds, totalMs: Math.round(ms), perCallMs: Number((ms / rounds).toFixed(3)) }));
