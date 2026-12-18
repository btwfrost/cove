// API router assembly. Shared helpers live under ./api/ and route groups
// under ./routes/.
import { createDeps } from './api/deps.mjs';
import { fail } from './api/http.mjs';
import { addAccountRoutes } from './routes/account.mjs';
import { addGuildRoutes } from './routes/guilds.mjs';
import { addMessageRoutes } from './routes/messages.mjs';
import { addDmRoutes } from './routes/dms.mjs';
import { addModerationRoutes } from './routes/moderation.mjs';
import { addBotRoutes } from './routes/bots.mjs';
import { addEmailInviteRoutes } from './routes/emailInvites.mjs';
import { addPrivacyRoutes } from './routes/privacy.mjs';
import { addBotDirectoryRoutes } from './routes/botDirectory.mjs';
import { addBotOAuthRoutes } from './routes/botOAuth.mjs';
import { addBillingRoutes } from './routes/billing.mjs';
import { addDiscordImportRoutes } from './routes/discordImport.mjs';
import { addHangoutRoutes } from './routes/hangouts.mjs';
import { addNotificationRoutes } from './routes/notifications.mjs';
import { addInsightsRoutes } from './routes/insights.mjs';
import { addLinkPreviewRoutes } from './routes/linkPreview.mjs';
import { addWebhookRoutes } from './routes/webhooks.mjs';
import { addSfuRoutes } from './routes/sfu.mjs';

export function createApi(express) {
  const router = express.Router();
  const deps = createDeps();

  addAccountRoutes(express, router, deps);
  addBillingRoutes(router, deps);
  addDiscordImportRoutes(router, deps);
  addHangoutRoutes(router, deps);
  addNotificationRoutes(router, deps);
  addInsightsRoutes(router, deps);
  addGuildRoutes(router, deps);
  addWebhookRoutes(router, deps);
  addSfuRoutes(router, deps);
  addMessageRoutes(router, deps);
  addLinkPreviewRoutes(router, deps);
  addDmRoutes(router, deps);
  addModerationRoutes(router, deps);
  // The directory route must answer before /bots/:id, so it is added first.
  addBotDirectoryRoutes(express, router, deps);
  addBotOAuthRoutes(express, router, deps);
  addBotRoutes(express, router, deps);
  addEmailInviteRoutes(express, router, deps);
  addPrivacyRoutes(express, router, deps);

  router.use((_req, res) => fail(res, 404, 'Not found.'));
  return router;
}
