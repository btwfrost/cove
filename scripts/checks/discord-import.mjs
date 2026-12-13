import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

const GUILD = '123456789012345678';
const TOKEN = 'bot.token.for.a.test.server';

const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === `/api/v10/guilds/${GUILD}`) {
    res.end(JSON.stringify({ id: GUILD, name: 'Pinewood', icon: null }));
    return;
  }
  if (req.url === `/api/v10/guilds/${GUILD}/channels`) {
    res.end(
      JSON.stringify([
        { id: '1', type: 4, name: 'Talk', position: 1 },
        { id: '2', type: 0, name: 'general', parent_id: '1', position: 1, topic: 'Say hello', rate_limit_per_user: 5 },
        { id: '3', type: 2, name: 'Lounge', parent_id: '1', position: 2 },
        { id: '4', type: 15, name: 'forum', parent_id: '1', position: 3 },
      ]),
    );
    return;
  }
  if (req.url === `/api/v10/guilds/${GUILD}/roles`) {
    res.end(
      JSON.stringify([
        { id: GUILD, name: '@everyone', color: 0, position: 0 },
        { id: '9', name: 'Greeter', color: 0x3ee0bb, position: 2 },
      ]),
    );
    return;
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ message: 'not found' }));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
process.env.DISCORD_API_BASE = `http://127.0.0.1:${port}/api/v10`;
const { previewDiscord } = await import('../../server/routes/discordImport.mjs');

test.after(() => server.close());

test('a dry run maps categories, text and voice but skips forums', async () => {
  const preview = await previewDiscord(GUILD, TOKEN);
  assert.equal(preview.name, 'Pinewood');
  assert.equal(preview.counts.categories, 1);
  assert.equal(preview.counts.channels, 2);
  assert.equal(preview.counts.roles, 1);
  assert.equal(preview.channels[0].categoryIndex, 0);
  assert.equal(preview.channels[0].slowmode, 5);
  assert.equal(preview.channels[1].type, 'voice');
  assert.ok(preview.warnings.some((warning) => warning.includes('forum')));
  assert.ok(!JSON.stringify(preview).includes(TOKEN));
});

test('an invalid server id is refused without a Discord call', async () => {
  await assert.rejects(() => previewDiscord('nope', TOKEN), /server ID/);
});
