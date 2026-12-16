import crypto from 'node:crypto';
import { one, pickColor, run, tx } from '../../db.mjs';
import { saveMedia } from '../../mediaStore.mjs';
import { planMaxGuilds } from '../../billing.mjs';
import { previewDiscord } from './preview.mjs';

/** Creates the Cove server and writes the previewed structure in one transaction. */
export async function importDiscord({ userId, guildId, token, deps }) {
  const structure = await previewDiscord(guildId, token);
  const account = await one('SELECT plan FROM users WHERE id = $1', [userId]);
  const maxServers = planMaxGuilds(account?.plan);
  const ownedRow = await one('SELECT count(*)::int AS n FROM guilds WHERE owner_id = $1', [userId]);
  if ((ownedRow?.n ?? 0) >= maxServers) {
    const error = new Error(
      `Your plan allows ${maxServers} servers. Delete one or upgrade to import another.`,
    );
    error.status = 400;
    throw error;
  }

  const coveGuildId = await deps.createGuildFor(
    userId,
    structure.name,
    pickColor(structure.guildId),
  );
  try {
    await tx(async (client) => {
      await client.query('DELETE FROM channels WHERE guild_id = $1', [coveGuildId]);
      await client.query('DELETE FROM channel_categories WHERE guild_id = $1', [coveGuildId]);
      await client.query('DELETE FROM guild_roles WHERE guild_id = $1', [coveGuildId]);

      const categoryIds = [];
      for (const category of structure.categories) {
        const categoryId = crypto.randomUUID();
        categoryIds.push(categoryId);
        await client.query(
          'INSERT INTO channel_categories (id, guild_id, name, position, created_at) VALUES ($1, $2, $3, $4, $5)',
          [categoryId, coveGuildId, category.name, category.position, Date.now()],
        );
      }

      let welcomeId = null;
      let firstTextId = null;
      for (const channel of structure.channels) {
        const channelId = crypto.randomUUID();
        const categoryId =
          Number.isInteger(channel.categoryIndex) && channel.categoryIndex >= 0
            ? categoryIds[channel.categoryIndex] ?? null
            : null;
        await client.query(
          `INSERT INTO channels
             (id, guild_id, name, type, topic, position, slowmode_seconds, category_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            channelId,
            coveGuildId,
            channel.name,
            channel.type,
            channel.topic,
            channel.position,
            channel.slowmode,
            categoryId,
            Date.now(),
          ],
        );
        if (channel.type === 'text') {
          if (channel.name.toLowerCase() === 'welcome') welcomeId = channelId;
          if (!firstTextId) firstTextId = channelId;
        }
      }
      if (!firstTextId) {
        firstTextId = crypto.randomUUID();
        await client.query(
          "INSERT INTO channels (id, guild_id, name, type, topic, position, created_at) VALUES ($1, $2, 'general', 'text', '', 0, $3)",
          [firstTextId, coveGuildId, Date.now()],
        );
      }
      await client.query('UPDATE guilds SET welcome_channel_id = $1 WHERE id = $2', [
        welcomeId ?? firstTextId,
        coveGuildId,
      ]);
      for (const role of structure.roles) {
        await client.query(
          'INSERT INTO guild_roles (id, guild_id, name, color, permissions, position, hoist, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [
            crypto.randomUUID(),
            coveGuildId,
            role.name,
            role.color,
            0,
            role.position,
            role.hoist === true,
            Date.now(),
          ],
        );
      }
    });
  } catch (error) {
    await run('DELETE FROM guilds WHERE id = $1', [coveGuildId]).catch(() => undefined);
    throw error;
  }
  const warnings = [...structure.warnings];
  // Pictures are fetched after the structure, so one failed emoji does not
  // roll back the server the owner just made.
  let emojiCount = 0;
  for (const [index, emoji] of structure.emojis.entries()) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      let bytes;
      try {
        const response = await fetch(emoji.url, {
          headers: { accept: 'image/png,image/gif', 'user-agent': 'CoveImport/1' },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Discord did not send the emoji.');
        bytes = Buffer.from(await response.arrayBuffer());
      } finally {
        clearTimeout(timer);
      }
      if (bytes.length === 0 || bytes.length > 512 * 1024) throw new Error('Too large.');
      const mime = deps.imageMime(bytes);
      if (!mime) throw new Error('Not a picture.');
      const mediaId = crypto.randomUUID();
      await saveMedia({
        id: mediaId,
        ownerId: userId,
        kind: 'emoji',
        mime,
        bytes,
        createdAt: Date.now(),
      });
      await run(
        `INSERT INTO guild_emojis (id, guild_id, name, media_id, created_by, created_at, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [crypto.randomUUID(), coveGuildId, emoji.name, mediaId, userId, Date.now(), index + 1],
      );
      emojiCount += 1;
    } catch {
      warnings.push(`The emoji “${emoji.name}” could not be copied.`);
    }
  }
  if (emojiCount) {
    warnings.push(`${emojiCount} custom emoji copied. They are in Server settings → Emoji.`);
  }
  if (structure.iconUrl) {
    try {
      // The URL is built only from Discord's numeric server id and its hex
      // icon hash, so a preview cannot point the server at another host.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      let response;
      let bytes;
      try {
        response = await fetch(structure.iconUrl, {
          headers: { accept: 'image/png,image/jpeg,image/webp', 'user-agent': 'CoveImport/1' },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('Discord did not send the icon.');
        bytes = Buffer.from(await response.arrayBuffer());
      } finally {
        clearTimeout(timer);
      }
      if (bytes.length === 0 || bytes.length > 2 * 1024 * 1024) {
        throw new Error('The icon is empty or too large.');
      }
      const mime = deps.imageMime(bytes);
      if (!mime) throw new Error('The icon is not a supported picture.');
      const mediaId = crypto.randomUUID();
      await saveMedia({
        id: mediaId,
        ownerId: userId,
        kind: 'icon',
        mime,
        bytes,
        createdAt: Date.now(),
      });
      await run('UPDATE guilds SET icon_media_id = $1 WHERE id = $2', [mediaId, coveGuildId]);
    } catch {
      warnings.push('The server icon could not be copied. Add one in the server settings.');
    }
  }

  return { structure: { ...structure, warnings }, guildId: coveGuildId };
}
