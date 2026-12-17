// Feature checks for appearance, server folders, account export and public pages.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { apiFetch, createUserWithSession } from '../helpers.mjs';

export async function runAppearanceLayoutAndPageChecks(ctx) {
  const { base, db, owner, member, guild, hashPassword, password } = ctx;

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
      /<link rel="stylesheet" href="\/public-pages\.css\?v=[a-f0-9]+" \/>/,
      `${pathname} links the cached public stylesheet`,
    );
    assert.ok(
      html.includes('<a class="skip-link" href="#main">Skip to content</a>'),
      `${pathname} has a skip link`,
    );
    assert.ok(html.includes('<main id="main" tabindex="-1">'), `${pathname} has a main target`);
  }
  const statusPageHtml = await (await fetch(`${base}/status`)).text();
  assert.ok(
    statusPageHtml.includes('id="status-data"'),
    'the status page carries its first snapshot for browser refreshes',
  );

  // The public CSS is one cached file, not repeated inside every page.
  const guestPlans = await fetch(`${base}/plans`);
  const guestPlansHtml = await guestPlans.text();
  assert.match(guestPlans.headers.get('cache-control') ?? '', /public/, 'guest plans page is cacheable');
  assert.ok(guestPlansHtml.includes('Create a free account'), 'guest plans page shows sign-up');
  assert.ok(guestPlansHtml.includes('href="/app?mode=register"'), 'guest plans page links to register');
  assert.ok(guestPlansHtml.includes('Start free'), 'guest plans page offers the free start');
  assert.ok(guestPlansHtml.includes('Make an account to upgrade'), 'guest plans page asks for an account to upgrade');
  assert.ok(!guestPlansHtml.includes('.p-status-card'), 'public page CSS is not repeated inline');
  const cssHref = /<link rel="stylesheet" href="(\/public-pages\.css\?v=[a-f0-9]+)" \/>/.exec(
    guestPlansHtml,
  )?.[1];
  assert.ok(cssHref, 'the plans page links a versioned stylesheet');
  const cssResponse = await fetch(`${base}${cssHref}`);
  const css = await cssResponse.text();
  assert.equal(cssResponse.status, 200, 'the public stylesheet answers');
  assert.match(
    cssResponse.headers.get('cache-control') ?? '',
    /max-age=31536000/,
    'the versioned stylesheet has a long cache',
  );
  assert.match(cssResponse.headers.get('cache-control') ?? '', /immutable/, 'the versioned stylesheet is immutable');
  assert.ok(css.includes('.p-status-card'), 'the stylesheet holds the public page rules');
  const bareCss = await fetch(`${base}/public-pages.css`);
  assert.equal(bareCss.status, 200, 'the bare stylesheet URL answers');
  assert.doesNotMatch(
    bareCss.headers.get('cache-control') ?? '',
    /immutable/,
    'the bare stylesheet URL does not get an immutable cache',
  );
  assert.match(
    bareCss.headers.get('cache-control') ?? '',
    /max-age=0/,
    'the bare stylesheet URL revalidates',
  );

  // An expired or junk session cookie must not unlock the signed-in page.
  const badCookiePlans = await fetch(`${base}/plans`, {
    headers: { cookie: 'cove_session=not-a-real-session-token' },
  });
  const badCookieHtml = await badCookiePlans.text();
  assert.equal(badCookiePlans.status, 200, 'a junk session cookie still gets the plans page');
  assert.ok(badCookieHtml.includes('Create a free account'), 'a junk cookie gets the guest page');
  assert.ok(!badCookieHtml.includes('You are on '), 'a junk cookie does not get account wording');
  assert.match(
    badCookiePlans.headers.get('cache-control') ?? '',
    /public/,
    'a junk cookie response stays cacheable like the guest page',
  );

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
    signedPlansHtml.includes('You are on Cove Free.'),
    'signed-in plans page names the real current plan',
  );
  assert.ok(
    signedPlansHtml.includes('href="/settings/account"'),
    'signed-in plans page links to account settings',
  );
  assert.ok(signedPlansHtml.includes('Manage your plan'), 'signed-in plans page shows the manage link');
  assert.ok(signedPlansHtml.includes('Open Cove'), 'signed-in plans page opens the app from the free plan');
  assert.ok(signedPlansHtml.includes('Choose Cove Plus'), 'signed-in plans page offers the paid upgrade');
  assert.ok(signedPlansHtml.includes('Choose Cove Pro'), 'signed-in plans page offers the pro upgrade');
  assert.ok(
    !signedPlansHtml.includes('Create a free account'),
    'signed-in plans page does not ask to make an account',
  );
  assert.ok(
    !signedPlansHtml.includes('Make an account to upgrade'),
    'signed-in plans page does not ask for an account to upgrade',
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

  // A paid account sees its own plan as current on both addresses.
  const plusUser = await createUserWithSession(db, hashPassword(password), 'plans_plus');
  await db.run('UPDATE users SET plan = $1 WHERE id = $2', ['plus', plusUser.id]);
  for (const pathname of ['/plans', '/pricing']) {
    const plusResponse = await fetch(`${base}${pathname}`, { headers: { cookie: plusUser.cookie } });
    const plusHtml = await plusResponse.text();
    assert.equal(plusResponse.status, 200, `paid account gets ${pathname}`);
    assert.match(
      plusResponse.headers.get('cache-control') ?? '',
      /private, no-store/,
      `paid account ${pathname} is not shared by caches`,
    );
    assert.ok(plusHtml.includes('You are on Cove Plus.'), `paid account sees its plan on ${pathname}`);
    assert.ok(plusHtml.includes('>Current plan<'), `paid account sees the current plan label on ${pathname}`);
    assert.ok(plusHtml.includes('Choose Cove Pro'), `paid account can move up on ${pathname}`);
    assert.ok(!plusHtml.includes('Choose Cove Plus'), `paid account is not asked to buy Plus on ${pathname}`);
    assert.ok(!plusHtml.includes('Create a free account'), `paid account sees no sign-up on ${pathname}`);
  }

  // When the plan lookup fails, account links stay and the response is private.
  const { plansPage } = await import('../../../../server/publicContentPages.mjs');
  const unknownPlanHtml = plansPage({ signedIn: true, planKnown: false });
  assert.ok(
    unknownPlanHtml.includes('Your plan is in your account.'),
    'failed plan lookup keeps the account wording',
  );
  assert.ok(
    unknownPlanHtml.includes('We could not read your plan just now.'),
    'failed plan lookup tells the visitor to check Account settings',
  );
  assert.ok(unknownPlanHtml.includes('Manage in Account'), 'failed plan lookup keeps the account action');
  assert.ok(unknownPlanHtml.includes('Open Cove'), 'failed plan lookup keeps the app link');
  assert.ok(unknownPlanHtml.includes('Manage your plan'), 'failed plan lookup keeps the manage link');
  assert.ok(!unknownPlanHtml.includes('You are on '), 'failed plan lookup does not guess a plan');
  assert.ok(!unknownPlanHtml.includes('Create a free account'), 'failed plan lookup hides sign-up');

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
