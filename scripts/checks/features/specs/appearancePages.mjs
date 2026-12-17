// Feature checks for appearance, server folders, account export and public pages.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch } from '../helpers.mjs';

export async function runAppearanceLayoutAndPageChecks(ctx) {
  const { base, owner, member, guild } = ctx;

  /* ---------------------------------- appearance, server folders and pages */

  const badAppearance = await apiFetch(base, '/api/account/appearance', {
    method: 'PUT',
    cookie: owner,
    body: {
      appearance: { theme: 'not-a-theme', customUrl: 'javascript:alert(1)', dim: 999 },
    },
  });
  assert.equal(badAppearance.status, 200, 'appearance saves safe defaults');
  assert.deepEqual(badAppearance.data.appearance, {
    theme: 'midnight',
    customUrl: '',
    dim: 80,
  });

  const savedAppearance = await apiFetch(base, '/api/account/appearance', {
    method: 'PUT',
    cookie: owner,
    body: {
      appearance: { theme: 'aurora', customUrl: 'https://example.com/bg.jpg', dim: 55 },
    },
  });
  assert.equal(savedAppearance.status, 200, 'a theme can be saved to the account');
  assert.equal(savedAppearance.data.appearance.theme, 'aurora');
  const appearanceBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.deepEqual(
    appearanceBoot.data.appearance,
    { theme: 'aurora', customUrl: 'https://example.com/bg.jpg', dim: 55 },
    'the saved appearance comes back on bootstrap',
  );
  const memberAppearanceBoot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(memberAppearanceBoot.data.appearance, null, 'appearance belongs to one account');
  const noAppearanceAuth = await apiFetch(base, '/api/account/appearance', {
    method: 'PUT',
    body: { appearance: { theme: 'ocean', customUrl: '', dim: 30 } },
  });
  assert.equal(noAppearanceAuth.status, 401, 'appearance needs sign-in');

  const extraGuildCreate = await apiFetch(base, '/api/guilds', {
    method: 'POST',
    cookie: owner,
    body: { name: 'Rail Folder Test' },
  });
  assert.equal(extraGuildCreate.status, 201, 'a second server was made for the rail');
  const extraGuild = extraGuildCreate.data.guild;
  const folderId = crypto.randomUUID();
  const layoutSave = await apiFetch(base, '/api/account/server-layout', {
    method: 'PUT',
    cookie: owner,
    body: {
      serverLayout: {
        items: [
          { type: 'folder', id: folderId, name: 'Work', color: '#3ba55d', guildIds: [guild.id] },
          { type: 'guild', id: extraGuild.id },
        ],
      },
    },
  });
  assert.equal(layoutSave.status, 200, `save server layout: ${JSON.stringify(layoutSave.data)}`);
  assert.equal(layoutSave.data.serverLayout.items[0]?.type, 'folder');
  assert.equal(layoutSave.data.serverLayout.items[0]?.guildIds?.[0], guild.id);
  const layoutBoot = await apiFetch(base, '/api/bootstrap', { cookie: owner });
  assert.deepEqual(
    layoutBoot.data.serverLayout,
    layoutSave.data.serverLayout,
    'server folders and order come back on bootstrap',
  );
  const memberLayoutBoot = await apiFetch(base, '/api/bootstrap', { cookie: member });
  assert.equal(memberLayoutBoot.data.serverLayout, null, 'server layout belongs to one account');

  const dirtyLayout = await apiFetch(base, '/api/account/server-layout', {
    method: 'PUT',
    cookie: owner,
    body: {
      serverLayout: {
        items: [
          {
            type: 'folder',
            id: 'not-a-uuid',
            name: '  Work\troom  ',
            color: 'red',
            guildIds: [guild.id, '00000000-0000-4000-8000-000000000000'],
          },
          { type: 'guild', id: guild.id },
          { type: 'guild', id: extraGuild.id },
        ],
      },
    },
  });
  assert.equal(dirtyLayout.status, 200, 'a dirty layout is cleaned, not stored raw');
  const cleanItems = dirtyLayout.data.serverLayout.items;
  assert.equal(cleanItems.length, 2, 'the duplicate server and unknown id are gone');
  assert.match(cleanItems[0].id, /^[0-9a-f-]{36}$/, 'a bad folder id is replaced');
  assert.equal(cleanItems[0].name, 'Work room', 'folder name is cleaned');
  assert.equal(cleanItems[0].color, '#5865f2', 'a bad folder colour gets the default');
  assert.deepEqual(cleanItems[0].guildIds, [guild.id], 'only a real member server stays in the folder');
  assert.equal(cleanItems[1].id, extraGuild.id);
  const badLayout = await apiFetch(base, '/api/account/server-layout', {
    method: 'PUT',
    cookie: owner,
    body: { serverLayout: 'nope' },
  });
  assert.equal(badLayout.status, 400, 'a non-object layout is refused');
  const noLayoutAuth = await apiFetch(base, '/api/account/server-layout', {
    method: 'PUT',
    body: { serverLayout: { items: [] } },
  });
  assert.equal(noLayoutAuth.status, 401, 'a server layout needs sign-in');

  const exported = await apiFetch(base, '/api/account/export', { cookie: owner });
  assert.equal(exported.status, 200, 'the account export answers');
  assert.equal(exported.data?.profile?.appearance?.theme, 'aurora', 'the export keeps the saved theme');
  assert.equal(exported.data?.profile?.appearance?.dim, 55, 'the export keeps the saved dim level');
  const exportedLayout = exported.data?.profile?.serverLayout?.items ?? [];
  assert.equal(exportedLayout[0]?.type, 'folder', 'the export keeps the server folder');
  assert.equal(exportedLayout[0]?.name, 'Work room');
  assert.deepEqual(exportedLayout[0]?.guildIds, [guild.id], 'the exported folder keeps its server');
  assert.equal(exportedLayout[1]?.id, extraGuild.id, 'the exported layout keeps the server order');

  const analyticsTag =
    '<script defer src="https://stats.pastesite.com/script.js" data-website-id="071867d9-8de3-4ec1-8593-5a9db9e37913"></script>';
  const landingResponse = await fetch(`${base}/`);
  const landingHtml = await landingResponse.text();
  assert.ok(landingHtml.includes(analyticsTag), 'the landing page loads the Umami script');
  const cspHeader = landingResponse.headers.get('content-security-policy') ?? '';
  assert.match(cspHeader, /script-src[^;]*https:\/\/stats\.pastesite\.com/, 'CSP allows the Umami script');
  assert.match(cspHeader, /connect-src[^;]*https:\/\/stats\.pastesite\.com/, 'CSP allows Umami to send events');
  assert.ok(
    !/no tracking/i.test(landingHtml),
    'the landing page no longer claims there is no analytics at all',
  );
  const appShellResponse = await fetch(`${base}/app`);
  const appShellHtml = await appShellResponse.text();
  assert.ok(appShellHtml.includes(analyticsTag), 'the app shell loads the Umami script');
  const faqResponse = await fetch(`${base}/faq`);
  const faqHtml = await faqResponse.text();
  assert.ok(faqHtml.includes(analyticsTag), 'the FAQ page loads the Umami script');
  assert.match(faqHtml, /Umami analytics from stats\.pastesite\.com/, 'the FAQ names the analytics service');
  const privacyShell = await fetch(`${base}/privacy`);
  const privacyHtml = await privacyShell.text();
  assert.ok(privacyHtml.includes(analyticsTag), 'the legal pages load the Umami script');

  /* --------------------------------------------------------- public pages */

  for (const [pathname, heading] of [
    ['/support', 'How can we help?'],
    ['/plans', 'More room, when your group grows.'],
    ['/pricing', 'More room, when your group grows.'],
    ['/donate', 'Give once. Keep Cove small.'],
    ['/contact', 'Contact the operator'],
    ['/status', 'Cove Status'],
    ['/terms', 'Terms of service'],
  ]) {
    const response = await fetch(`${base}${pathname}`);
    assert.equal(response.status, 200, `${pathname} answers`);
    const html = await response.text();
    assert.doesNotMatch(html, /<div id="root">/, `${pathname} is server-rendered, not the app shell`);
    assert.ok(html.includes(heading), `${pathname} carries its heading in the HTML`);
    assert.match(
      html,
      /<link rel="stylesheet" href="\/public-pages\.css\?v=\d+" \/>/,
      `${pathname} links the cached public stylesheet`,
    );
  }

  // The public CSS is one cached file, not repeated inside every page.
  const guestPlans = await fetch(`${base}/plans`);
  const guestPlansHtml = await guestPlans.text();
  assert.match(guestPlans.headers.get('cache-control') ?? '', /public/, 'guest plans page is cacheable');
  assert.ok(guestPlansHtml.includes('Create a free account'), 'guest plans page shows sign-up');
  assert.ok(guestPlansHtml.includes('href="/app?mode=register"'), 'guest plans page links to register');
  assert.ok(guestPlansHtml.includes('Start free'), 'guest plans page offers the free start');
  assert.ok(guestPlansHtml.includes('Make an account to upgrade'), 'guest plans page asks for an account to upgrade');
  assert.ok(!guestPlansHtml.includes('.p-status-card'), 'public page CSS is not repeated inline');
  const cssResponse = await fetch(`${base}/public-pages.css?v=1`);
  const css = await cssResponse.text();
  assert.equal(cssResponse.status, 200, 'the public stylesheet answers');
  assert.match(
    cssResponse.headers.get('cache-control') ?? '',
    /max-age=31536000/,
    'the public stylesheet has a long cache',
  );
  assert.match(cssResponse.headers.get('cache-control') ?? '', /immutable/, 'the public stylesheet is immutable');
  assert.ok(css.includes('.p-status-card'), 'the stylesheet holds the public page rules');

  // A signed-in visitor gets account actions and a private response.
  const signedPlans = await fetch(`${base}/plans`, { headers: { cookie: owner } });
  const signedPlansHtml = await signedPlans.text();
  assert.equal(signedPlans.status, 200, 'signed-in plans page answers');
  assert.match(
    signedPlans.headers.get('cache-control') ?? '',
    /private, no-store/,
    'signed-in plans page is not shared by caches',
  );
  assert.ok(
    signedPlansHtml.includes('Your plan belongs to your account.'),
    'signed-in plans page shows account wording',
  );
  assert.ok(
    signedPlansHtml.includes('href="/settings/account"'),
    'signed-in plans page links to account settings',
  );
  assert.ok(signedPlansHtml.includes('Manage your plan'), 'signed-in plans page shows the manage link');
  assert.ok(signedPlansHtml.includes('Open Cove'), 'signed-in plans page opens the app from the free plan');
  assert.ok(signedPlansHtml.includes('Manage in Account'), 'signed-in plans page sends paid plans to account settings');
  assert.ok(
    !signedPlansHtml.includes('Create a free account'),
    'signed-in plans page does not ask to make an account',
  );
  const signedPricing = await fetch(`${base}/pricing`, { headers: { cookie: owner } });
  const signedPricingHtml = await signedPricing.text();
  assert.match(
    signedPricing.headers.get('cache-control') ?? '',
    /private, no-store/,
    'signed-in pricing page is not shared by caches',
  );
  assert.match(
    signedPricingHtml,
    /Manage your plan/,
    'signed-in pricing address shows the same account action',
  );

  // Old donation return links on /support still reach /donate.
  const supportRedirect = await fetch(`${base}/support?donation=thanks`, { redirect: 'manual' });
  assert.equal(supportRedirect.status, 302, 'old support donation links redirect');
  assert.equal(
    supportRedirect.headers.get('location'),
    '/donate?donation=thanks',
    'the redirect keeps the donation answer',
  );

  // The status view model is served once and shared with the browser helper.
  const statusViewResponse = await fetch(`${base}/shared/statusView.js`);
  const statusViewJs = await statusViewResponse.text();
  assert.equal(statusViewResponse.status, 200, 'the shared status view module answers');
  assert.match(
    statusViewResponse.headers.get('content-type') ?? '',
    /javascript/,
    'the status view module is JavaScript',
  );
  assert.match(statusViewJs, /export function statusSummary/, 'the status module exports the shared summary');
  const publicScript = await (await fetch(`${base}/public-pages.js`)).text();
  assert.ok(
    publicScript.includes("from '/shared/statusView.js'"),
    'the public page helper imports the shared status module',
  );

  // Public pages are indexable with their own canonical address. /pricing is
  // the same page as /plans, so it points its canonical there.
  for (const [pathname, canonical] of [
    ['/plans', '/plans'],
    ['/pricing', '/plans'],
    ['/support', '/support'],
    ['/donate', '/donate'],
  ]) {
    const response = await fetch(`${base}${pathname}`);
    const html = await response.text();
    assert.match(html, /<meta name="robots" content="index, follow/, `${pathname} is indexable`);
    assert.ok(
      html.includes(`<link rel="canonical" href="${base}${canonical}" />`),
      `${pathname} has canonical ${canonical}`,
    );
  }
  const privateApp = await fetch(`${base}/app`);
  assert.match(
    privateApp.headers.get('x-robots-tag') ?? '',
    /noindex/,
    'the app shell stays out of search results',
  );
  const botDirectory = await fetch(`${base}/bots/directory`);
  const botDirectoryHtml = await botDirectory.text();
  assert.match(botDirectoryHtml, /<meta name="robots" content="index, follow/, 'the bot directory is indexable');
  assert.ok(
    botDirectoryHtml.includes(`<link rel="canonical" href="${base}/bots/directory" />`),
    'the bot directory has its own canonical address',
  );
  const sitemapResponse = await fetch(`${base}/sitemap.xml`);
  const sitemap = await sitemapResponse.text();
  assert.equal(sitemapResponse.status, 200, 'the sitemap answers');
  for (const pathname of ['/bots/directory', '/plans', '/support', '/donate', '/servers', '/import']) {
    assert.ok(sitemap.includes(`<loc>${base}${pathname}</loc>`), `the sitemap lists ${pathname}`);
  }
  assert.ok(!sitemap.includes(`<loc>${base}/pricing</loc>`), 'the sitemap lists the canonical plans page only');
  const robotsResponse = await fetch(`${base}/robots.txt`);
  const robots = await robotsResponse.text();
  assert.equal(robotsResponse.status, 200, 'robots.txt answers');
  assert.ok(robots.includes(`Sitemap: ${base}/sitemap.xml`), 'robots.txt points at the sitemap');
  assert.ok(robots.includes('Disallow: /api/'), 'robots.txt keeps the API out of search');

  const importResponse = await fetch(`${base}/import`);
  assert.equal(importResponse.status, 200, 'the import page answers');
  const importHtml = await importResponse.text();
  assert.match(importHtml, /Move a Discord server to Cove/);
  assert.match(importHtml, /The server name and icon/, 'the import page says the icon comes over');
  assert.ok(
    importHtml.includes(`<link rel="canonical" href="${base}/import" />`),
    'the import page has its own canonical address',
  );
}
