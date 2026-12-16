// Developer routes for bots, and the small API a bot uses with its token.
import { registerDeveloperRoutes } from './bots/developer.mjs';
import { registerTokenRoutes } from './bots/token.mjs';

export function addBotRoutes(express, router, deps) {
  registerDeveloperRoutes(router, deps);
  registerTokenRoutes(express, router, deps);
}
