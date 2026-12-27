import { NAME_POLICY } from '../../names.mjs';
import { turnstileEnabled, turnstileSiteKey } from '../../turnstile.mjs';
import { OPERATOR_NAME, SUPPORT_EMAIL } from '../../instance.mjs';
import { RUST_PREVIEW, installer } from '../../pages.mjs';
import { readWebBuild } from '../../webBuild.mjs';
import { cachedIceServers } from '../../rtc.mjs';
import { emailSignupOn } from './emailCodes.mjs';
import { DESKTOP_MINIMUM, desktopVersionOf, versionOlder } from './shared.mjs';

/** Health probe and public configuration used by the app shell. */
export function registerHealthRoute(router, deps) {
  const { now } = deps;
  router.get('/health', (_req, res) => res.json({ ok: true, at: now() }));
}

export function registerSystemRoutes(router, deps) {
  const { requireAuth } = deps;

  router.get('/config', (req, res) => {
    const desktop = desktopVersionOf(req);
    res.json({
      turnstileSiteKey: turnstileEnabled() ? turnstileSiteKey() : '',
      siteOrigin: process.env.SITE_ORIGIN || null,
      supportEmail: SUPPORT_EMAIL,
      operatorName: OPERATOR_NAME,
      emailSignup: emailSignupOn(),
      desktopVersion: installer().version,
      desktopMinimum: DESKTOP_MINIMUM,
      downloadUrl: '/download/windows',
      rustDesktopVersion: RUST_PREVIEW.version,
      rustDownloadUrl: '/download/rust',
      // Old shells do not report a usable version to the page. Their own user
      // agent still names the build, so an already signed-in window can show
      // the update banner too.
      desktopOutdated: Boolean(desktop && versionOlder(desktop, DESKTOP_MINIMUM)),
    });
  });

  // Open tabs poll this small answer. A new web build loads with a restart of
  // the page, so a UI change needs no new Windows installer.
  router.get('/update', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      webBuild: readWebBuild(),
      desktopVersion: installer().version,
      rustDesktopVersion: RUST_PREVIEW.version,
    });
  });

  // The same limits the server enforces, so the client can show them.
  router.get('/names/policy', (_req, res) => res.json(NAME_POLICY));

  router.get('/rtc-config', requireAuth, async (_req, res) => {
    try {
      res.json(await cachedIceServers());
    } catch (error) {
      console.error('[rtc]', error);
      res.json({ iceServers: [], provider: 'none' });
    }
  });
}
