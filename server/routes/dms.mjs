import { createDmHelpers } from './dms/helpers.mjs';
import { registerSocial } from './dms/social.mjs';
import { registerConversations } from './dms/conversations.mjs';
import { registerInvites } from './dms/invites.mjs';
import { registerMissed } from './dms/missed.mjs';
import { registerGroups } from './dms/groups.mjs';
import { registerMessages } from './dms/messages.mjs';

/** Routes in this file receive the shared helpers from `api.mjs`. */
export function addDmRoutes(router, deps) {
  const ctx = {
    ...deps,
    deps,
    ...createDmHelpers(deps),
  };

  registerSocial(router, ctx);
  registerConversations(router, ctx);
  registerInvites(router, ctx);
  registerMissed(router, ctx);
  registerGroups(router, ctx);
  registerMessages(router, ctx);
}
