import { all, one } from '../../db.mjs';

/** The operator username, read on each request as before. */
export function operatorName() {
  return (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();
}

export function reportClip(value, limit = 500) {
  return String(value ?? '').replace(/\r\n/g, '\n').slice(0, limit);
}

export function parseContext(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

/** A bounded copy of what was reported and the lines around it. */
export async function buildReportContext({ messageId, dmMessageId, groupDmId }) {
  if (messageId) {
    const msg = await one(
      `SELECT m.id, m.content, m.created_at, m.channel_id, u.username, u.display_name,
              c.name AS channel_name, g.name AS guild_name
         FROM messages m JOIN users u ON u.id = m.author_id
         JOIN channels c ON c.id = m.channel_id
         JOIN guilds g ON g.id = c.guild_id
        WHERE m.id = $1`,
      [messageId],
    );
    if (msg) {
      const before = await all(
        `SELECT m.id, m.content, m.created_at, u.display_name FROM messages m
           JOIN users u ON u.id = m.author_id
          WHERE m.channel_id = $1 AND m.id <> $2 AND m.created_at <= $3
          ORDER BY m.created_at DESC LIMIT 5`,
        [msg.channel_id, msg.id, msg.created_at],
      );
      const after = await all(
        `SELECT m.id, m.content, m.created_at, u.display_name FROM messages m
           JOIN users u ON u.id = m.author_id
          WHERE m.channel_id = $1 AND m.id <> $2 AND m.created_at > $3
          ORDER BY m.created_at ASC LIMIT 5`,
        [msg.channel_id, msg.id, msg.created_at],
      );
      return {
        kind: 'channel',
        guildName: msg.guild_name ?? null,
        channelName: msg.channel_name ?? null,
        message: {
          author: msg.display_name || msg.username,
          content: reportClip(msg.content),
          createdAt: msg.created_at,
        },
        nearby: [...before.reverse(), ...after].map((row) => ({
          id: row.id,
          author: row.display_name,
          content: reportClip(row.content, 240),
          createdAt: row.created_at,
        })),
      };
    }
  }
  if (dmMessageId) {
    const msg = await one(
      `SELECT m.id, m.content, m.created_at, m.dm_id, u.username, u.display_name,
              d.is_group, d.name AS dm_name
         FROM dm_messages m JOIN users u ON u.id = m.author_id
         JOIN dms d ON d.id = m.dm_id
        WHERE m.id = $1`,
      [dmMessageId],
    );
    if (msg) {
      const before = await all(
        `SELECT m.id, m.content, m.created_at, u.display_name FROM dm_messages m
           JOIN users u ON u.id = m.author_id
          WHERE m.dm_id = $1 AND m.id <> $2 AND m.created_at <= $3
          ORDER BY m.created_at DESC LIMIT 5`,
        [msg.dm_id, msg.id, msg.created_at],
      );
      const after = await all(
        `SELECT m.id, m.content, m.created_at, u.display_name FROM dm_messages m
           JOIN users u ON u.id = m.author_id
          WHERE m.dm_id = $1 AND m.id <> $2 AND m.created_at > $3
          ORDER BY m.created_at ASC LIMIT 5`,
        [msg.dm_id, msg.id, msg.created_at],
      );
      return {
        kind: msg.is_group ? 'group' : 'direct',
        dmName: msg.dm_name ?? null,
        message: {
          author: msg.display_name || msg.username,
          content: reportClip(msg.content),
          createdAt: msg.created_at,
        },
        nearby: [...before.reverse(), ...after].map((row) => ({
          id: row.id,
          author: row.display_name,
          content: reportClip(row.content, 240),
          createdAt: row.created_at,
        })),
      };
    }
  }
  if (groupDmId) {
    const group = await one('SELECT name FROM dms WHERE id = $1', [groupDmId]);
    const members = await all(
      `SELECT u.username, u.display_name FROM dm_members m
         JOIN users u ON u.id = m.user_id
        WHERE m.dm_id = $1 ORDER BY m.joined_at, u.display_name LIMIT 12`,
      [groupDmId],
    );
    return {
      kind: 'group',
      dmName: group?.name ?? null,
      members: members.map((row) => row.display_name || row.username),
    };
  }
  return null;
}
