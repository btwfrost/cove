// API route mounts that answer before the main API router.
import express from 'express';
import { statusHandler } from '../status.mjs';
import { createGifRouter } from '../gif.mjs';
import { createPolicy } from '../policy.mjs';
import { createPush } from '../push.mjs';
import { createBusRouter } from '../internal.mjs';
import { createApi } from '../api.mjs';

export function installApiRoutes(app) {
  // Events from the other machines of this app. Off unless COVE_PEERS and
  // COVE_BUS_SECRET are set, and refused for anything that came via the proxy.
  app.use(createBusRouter(express));

  app.get('/api/status', statusHandler);

  // The GIF routes and the slow-mode/retention settings routes need to answer
  // before the main API router does. Slow-mode enforcement runs inside the
  // message route after its permission and validation checks.
  app.use('/api', createGifRouter(express));
  app.use('/api', createPolicy(express));
  app.use('/api', createPush(express));
  app.use('/api', createApi(express));
}
