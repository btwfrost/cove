import { BASE, STAMP, note, skip, visible, api } from '../harness.mjs';
import { checkServerChannels } from './serverSettingsChannels.mjs';
import { checkServerRoles } from './serverSettingsRoles.mjs';
import { checkServerModeration } from './serverModeration.mjs';

/**
 * Server settings and moderation through the browser: channels, categories,
 * invites, made roles, member roles, timeout, kick, ban, bans list and the
 * audit log. It makes its own server and deletes it at the end, so the shared
 * workspace server and member stay unchanged for later checks.
 *
 * The sections live in serverSettingsChannels.mjs, serverSettingsRoles.mjs and
 * serverModeration.mjs, and run in that order against one temporary server.
 */
export async function checkServerSettings(ctx) {
  const { owner } = ctx;
  const page = owner.page;
  const tag = `settings-${STAMP}`;
  const createdMessages = [];
  let labGuild = null;

  try {
    const created = await api(owner.context, 'POST', '/api/guilds', {
      name: `Settings Lab ${STAMP}`,
    });
    labGuild = created.body?.guild ?? null;
    note(
      created.status === 201 && Boolean(labGuild?.id),
      'a separate server is ready for settings checks',
    );
    if (!labGuild?.id) {
      skip('server settings checks', 'the separate server was not made');
      return;
    }
    const general = labGuild.channels.find((entry) => entry.name === 'general') ?? labGuild.channels[0];
    if (!general?.id) {
      note(false, 'the separate server has a text channel');
      return;
    }

    await page.goto(`${BASE}/g/${labGuild.id}/${general.id}`, { waitUntil: 'domcontentloaded' });
    const channelReady = await visible(
      page.getByRole('heading', { name: general.name }).first(),
      20000,
    );
    note(channelReady, 'the separate server opens for settings checks');
    if (!channelReady) {
      skip('server settings checks', 'the separate server did not open');
      return;
    }

    const fixture = { page, labGuild, general, tag, createdMessages };
    const channels = await checkServerChannels(ctx, fixture);
    fixture.inviteCode = channels.inviteCode;
    const roles = await checkServerRoles(ctx, fixture);
    fixture.role1 = roles.role1;
    fixture.role2 = roles.role2;
    fixture.roleRenamed = roles.roleRenamed;
    await checkServerModeration(ctx, fixture);
  } finally {
    for (const id of createdMessages) {
      if (id) await api(owner.context, 'DELETE', `/api/messages/${id}`).catch(() => undefined);
    }
    if (labGuild?.id) {
      await api(owner.context, 'DELETE', `/api/guilds/${labGuild.id}`).catch(() => undefined);
    }
  }
}
