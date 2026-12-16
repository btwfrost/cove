// Feature checks for Discord emoji preview and import through the mock API.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, MOCK_GUILD_ID, DISCORD_GOOD_TOKEN, DISCORD_BAD_TOKEN } from '../helpers.mjs';

export async function runDiscordImportChecks(ctx) {
  const { base, owner } = ctx;

  /* ------------------------------------------------ Discord emoji import */

  const discordPreview = await apiFetch(base, '/api/import/discord/preview', {
    method: 'POST',
    cookie: owner,
    body: { guildId: MOCK_GUILD_ID, token: DISCORD_GOOD_TOKEN },
  });
  assert.equal(discordPreview.status, 200, `discord preview: ${JSON.stringify(discordPreview.data)}`);
  assert.deepEqual(
    discordPreview.data.preview.emojis.map((row) => row.name),
    ['party_parrot', 'party_wave'],
    'the preview shows both Discord emoji',
  );
  assert.equal(discordPreview.data.preview.counts.emojis, 2);

  const badDiscordToken = await apiFetch(base, '/api/import/discord/preview', {
    method: 'POST',
    cookie: owner,
    body: { guildId: MOCK_GUILD_ID, token: DISCORD_BAD_TOKEN },
  });
  assert.equal(
    badDiscordToken.status,
    400,
    `a bad bot token is refused: ${JSON.stringify(badDiscordToken.data)}`,
  );
  assert.match(String(badDiscordToken.data?.error ?? ''), /bot token/i);

  const imported = await apiFetch(base, '/api/import/discord', {
    method: 'POST',
    cookie: owner,
    body: { guildId: MOCK_GUILD_ID, token: DISCORD_GOOD_TOKEN },
  });
  assert.equal(imported.status, 201, `discord import: ${JSON.stringify(imported.data)}`);
  assert.equal(imported.data.guild.name, 'Mock Discord');
  const importedGeneral = imported.data.guild.channels.find(
    (channel) => channel.name === 'general',
  );
  assert.ok(importedGeneral, 'the imported server has #general');

  const importedEmojiList = await apiFetch(
    base,
    `/api/guilds/${imported.data.guild.id}/emojis`,
    { cookie: owner },
  );
  assert.deepEqual(
    importedEmojiList.data.emojis.map((row) => row.name),
    ['party_parrot', 'party_wave'],
    'both Discord emoji were copied',
  );
  for (const emoji of importedEmojiList.data.emojis) {
    const picture = await fetch(`${base}${emoji.url}`, { headers: { cookie: owner } });
    assert.equal(picture.status, 200, `${emoji.name} has a picture`);
    assert.match(picture.headers.get('content-type') ?? '', /^image\//);
  }

  const useImported = await apiFetch(base, `/api/channels/${importedGeneral.id}/messages`, {
    method: 'POST',
    cookie: owner,
    body: { content: 'Imported :party_parrot:', id: crypto.randomUUID() },
  });
  assert.ok(
    [200, 201].includes(useImported.status),
    `use an imported emoji: ${JSON.stringify(useImported.data)}`,
  );
  const usedImported = await apiFetch(
    base,
    `/api/guilds/${imported.data.guild.id}/emojis`,
    { cookie: owner },
  );
  assert.equal(
    usedImported.data.emojis.find((row) => row.name === 'party_parrot')?.uses,
    1,
    'an imported emoji is usable and counted',
  );
}
