// Account routes. The handlers live in small modules under `routes/account/`.
import { registerAuthRegisterRoutes } from './account/authRegister.mjs';
import { registerAuthLoginRoutes } from './account/authLogin.mjs';
import { registerAuthRecoveryRoutes } from './account/authRecovery.mjs';
import { registerAuthChallengeRoutes } from './account/authChallenge.mjs';
import { registerDeviceRoutes } from './account/devices.mjs';
import { registerDraftRoutes } from './account/drafts.mjs';
import { registerScheduledRoutes } from './account/scheduled.mjs';
import { registerProfileRoutes } from './account/profile.mjs';
import { registerHealthRoute, registerSystemRoutes } from './account/system.mjs';
import { registerMediaRoutes } from './account/media.mjs';
import { registerBootstrapRoutes } from './account/bootstrap.mjs';
import { registerUserRoutes } from './account/users.mjs';
import { registerTwoFactorRoutes } from './account/twoFactor.mjs';

/** Routes in this file receive the shared helpers from `api.mjs`. */
export function addAccountRoutes(express, router, deps) {
  registerHealthRoute(router, deps);
  registerAuthRegisterRoutes(router, deps);
  registerAuthLoginRoutes(router, deps);
  registerAuthRecoveryRoutes(router, deps);
  registerAuthChallengeRoutes(router, deps);
  registerDeviceRoutes(router, deps);
  registerDraftRoutes(router, deps);
  registerScheduledRoutes(router, deps);
  registerProfileRoutes(router, deps);
  registerSystemRoutes(router, deps);
  registerMediaRoutes(router, express, deps);
  registerBootstrapRoutes(router, deps);
  registerUserRoutes(router, deps);
  registerTwoFactorRoutes(router, deps);
}
