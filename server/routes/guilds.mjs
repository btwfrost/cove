import { forgetPermissions } from '../perms.mjs';
import { addGuildCoreRoutes } from './guilds/core.mjs';
import { addGuildInviteRoutes } from './guilds/invites.mjs';
import { addGuildDirectoryRoutes } from './guilds/directory.mjs';
import { addGuildMemberRoutes } from './guilds/members.mjs';
import { addGuildRoleRoutes } from './guilds/roles.mjs';
import { addGuildEmojiRoutes } from './guilds/emojis.mjs';
import { addGuildTemplateRoutes } from './guilds/templates.mjs';
import { addGuildSettingsRoutes } from './guilds/settings.mjs';
import { addGuildChannelRoutes } from './guilds/channels.mjs';
import { addGuildAutoModRoutes } from './guilds/automod.mjs';
import { addGuildEventRoutes } from './guilds/events.mjs';
import { addGuildStickerRoutes } from './guilds/stickers.mjs';
import { addGuildSoundRoutes } from './guilds/sounds.mjs';
import { addGuildOnboardingRoutes } from './guilds/onboarding.mjs';
import { addGuildWelcomeRoutes } from './guilds/welcome.mjs';

/** Routes in this folder receive the shared helpers from `api.mjs`. */
export function addGuildRoutes(router, deps) {
  // A change to roles, channels or members can change a cached answer. Clear
  // the permission cache after a write that can change access.
  //
  // This router is shared with the message routes, so a blanket clear would
  // run after every chat message and throw away the whole cache: every
  // message then re-read the permissions of every member in the server. That
  // cost grows with the server, and a busy chat tipped into seconds per
  // message. Chat and read markers cannot change access, so they are skipped.
  const CHAT_ONLY =
    /^\/channels\/[^/]+\/(messages|typing|read)(\/|$)|^\/messages\/[^/]+(\/|$)|^\/webhooks\/[^/]+\/[^/]+$|^\/channels\/[^/]+\/voice\/sfu-token$/;
  router.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    if (CHAT_ONLY.test(req.path)) return next();
    // Clear whatever the answer is. A handler may change access and then
    // fail, and a 500 must not leave the old allow in place for 15 s. A
    // failed write only makes the next read slower, never wrong.
    res.on('finish', forgetPermissions);
    res.on('close', forgetPermissions);
    next();
  });

  addGuildCoreRoutes(router, deps);
  addGuildInviteRoutes(router, deps);
  addGuildDirectoryRoutes(router, deps);
  addGuildMemberRoutes(router, deps);
  addGuildRoleRoutes(router, deps);
  addGuildEmojiRoutes(router, deps);
  addGuildTemplateRoutes(router, deps);
  addGuildSettingsRoutes(router, deps);
  addGuildAutoModRoutes(router, deps);
  addGuildEventRoutes(router, deps);
  addGuildStickerRoutes(router, deps);
  addGuildSoundRoutes(router, deps);
  addGuildOnboardingRoutes(router, deps);
  addGuildWelcomeRoutes(router, deps);
  addGuildChannelRoutes(router, deps);
}
