import { createMessageHelpers } from './messages/shared.mjs';
import { registerChannelMessages } from './messages/channelMessages.mjs';
import { registerPolls } from './messages/polls.mjs';
import { registerMessageChanges } from './messages/messageChanges.mjs';
import { registerReactions } from './messages/reactions.mjs';
import { registerPins } from './messages/pins.mjs';
import { registerSaved } from './messages/saved.mjs';
import { registerActivity } from './messages/activity.mjs';
import { registerForums } from './messages/forums.mjs';
import { registerForwarding } from './messages/forwarding.mjs';

/** Routes in this file receive the shared helpers from `api.mjs`. */
export function addMessageRoutes(router, deps) {
  const ctx = {
    ...deps,
    deps,
    ...createMessageHelpers(deps),
  };

  registerChannelMessages(router, ctx);
  registerForums(router, ctx);
  registerPolls(router, ctx);
  registerMessageChanges(router, ctx);
  registerForwarding(router, ctx);
  registerReactions(router, ctx);
  registerPins(router, ctx);
  registerSaved(router, ctx);
  registerActivity(router, ctx);
}
