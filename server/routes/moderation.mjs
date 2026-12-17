import { registerInboxRoutes } from './moderation/inbox.mjs';
import { registerReportRoutes } from './moderation/reports.mjs';
import { registerAdminRoutes } from './moderation/admin.mjs';
import { registerSafetyRoutes } from './moderation/safety.mjs';

/** Routes in this file receive the shared helpers from `api.mjs`. */
export function addModerationRoutes(router, deps) {
  // Registration order matches the original single file.
  registerInboxRoutes(router, deps);
  registerReportRoutes(router, deps);
  registerAdminRoutes(router, deps);
  registerSafetyRoutes(router, deps);
}
