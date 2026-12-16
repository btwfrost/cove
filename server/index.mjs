// Cove server entry: wire the HTTP middleware and routes in order, then start
// the database, background jobs, realtime sockets and HTTP listener.
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { initDb } from './db.mjs';
import { attachRealtime } from './realtime.mjs';
import { purgeSessions } from './auth.mjs';
import { warmStatusCounts } from './status.mjs';
import { initPolicy } from './policy.mjs';
import { startMediaPrune } from './mediaPrune.mjs';
import { startRenewalReminders } from './renewals.mjs';
import { startHelperBot } from './helperBot.mjs';
import { startScheduledMessages } from './scheduled.mjs';
import {
  installBaseMiddleware,
  installApiMiddleware,
  errorHandler,
} from './http/middleware.mjs';
import { installSeoRoutes } from './http/seo.mjs';
import { installApiRoutes } from './http/apiRoutes.mjs';
import {
  installServiceWorkerRoute,
  installFrontendRoutes,
} from './http/frontend.mjs';
import { installDownloadRoutes } from './http/downloads.mjs';
import { installTurnstileEmbed } from './http/turnstileEmbed.mjs';
import { installPublicPages } from './http/publicPages.mjs';

// A failed request must never end the whole service. Express 4 does not catch a
// rejected handler, so this is the last line of defence: log it and keep going.
process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  console.error('[unhandled]', message);
});

// COVE_PORT wins so a host that injects its own PORT cannot move the API away
// from the port the web dev server proxies to.
const PORT = Number(process.env.COVE_PORT || process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const root = process.cwd();
const dist = path.join(root, 'dist');

const app = express();
app.disable('x-powered-by');

// Register middleware and routes in the same order as before the split.
installBaseMiddleware(app);
installSeoRoutes(app, { dist });
installApiMiddleware(app);
installApiRoutes(app);
installServiceWorkerRoute(app, { dist });
installDownloadRoutes(app);
installTurnstileEmbed(app);
installPublicPages(app);
installFrontendRoutes(app, { dist });
app.use(errorHandler);

await initDb().catch((error) => {
  console.error('[db] cannot reach the database:', error.message);
  console.error('Check DATABASE_URL in .env (Neon Console → Connect).');
  process.exit(1);
});

purgeSessions().catch(() => undefined);
void warmStatusCounts();
await initPolicy().catch(() => undefined);
startMediaPrune();
startRenewalReminders();
startScheduledMessages();
setInterval(() => void purgeSessions().catch(() => undefined), 60 * 60_000).unref();

const server = http.createServer(app);
attachRealtime(server);

server.listen(PORT, HOST, () => {
  console.log(`Cove listening on http://${HOST}:${PORT}`);
  startHelperBot({ port: PORT });
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
