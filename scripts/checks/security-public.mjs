// Security headers, public helper caching and signed-in cache isolation checks.
export async function checkPublicPages({ base, check, outsider }) {
  const home = await fetch(`${base}/`);
  await home.arrayBuffer();
  const wanted = [
    'x-content-type-options',
    'x-frame-options',
    'referrer-policy',
    'content-security-policy',
    'cross-origin-opener-policy',
    'cross-origin-resource-policy',
  ];
  const present = wanted.filter((name) => home.headers.get(name));
  check(`security headers on / (${present.length}/${wanted.length})`, present.length === wanted.length, wanted.filter((name) => !home.headers.get(name)).join(', '));

  // Public page helpers and shared modules must revalidate, and a public page
  // must not leak signed-in details into a shared cache.
  const helperFiles = [
    '/public-pages.js',
    '/public-shared.js',
    '/public-donate.js',
    '/public-contact.js',
    '/public-status.js',
    '/public-support.js',
    '/shared/statusView.js',
    '/shared/publicContent.js',
  ];
  const helperProblems = [];
  for (const helper of helperFiles) {
    const response = await fetch(`${base}${helper}`);
    const cache = response.headers.get('cache-control') ?? '';
    const type = response.headers.get('content-type') ?? '';
    await response.arrayBuffer();
    if (
      response.status !== 200 ||
      !/javascript/.test(type) ||
      !/max-age=0/.test(cache) ||
      /immutable/.test(cache)
    ) {
      helperProblems.push(`${helper}: ${response.status} ${type} ${cache}`);
    }
  }
  check(
    `public helper scripts answer as JavaScript and revalidate (${helperFiles.length})`,
    helperProblems.length === 0,
    helperProblems.join('; '),
  );

  const guestPlans = await fetch(`${base}/plans`);
  const guestPlansHtml = await guestPlans.text();
  const publicCssHref =
    /<link rel="stylesheet" href="(\/public-pages\.css\?v=[a-f0-9]+)" \/>/.exec(guestPlansHtml)?.[1] ?? '';
  const versionedCss = publicCssHref ? await fetch(`${base}${publicCssHref}`) : null;
  const bareCss = await fetch(`${base}/public-pages.css`);
  const versionedCache = versionedCss?.headers.get('cache-control') ?? '';
  const bareCache = bareCss.headers.get('cache-control') ?? '';
  await versionedCss?.arrayBuffer();
  await bareCss.arrayBuffer();
  check(
    'public CSS keeps the long cache only on its exact content version',
    Boolean(publicCssHref) &&
      Boolean(versionedCss) &&
      versionedCss.status === 200 &&
      /immutable/.test(versionedCache) &&
      !/immutable/.test(bareCache) &&
      /max-age=0/.test(bareCache),
    `href ${publicCssHref}, version ${versionedCache}, bare ${bareCache}`,
  );

  const signedPlans = await fetch(`${base}/plans`, { headers: { cookie: outsider } });
  const signedPlansHtml = await signedPlans.text();
  const publicHeaderNames = wanted.filter((name) => guestPlans.headers.get(name));
  const publicCache = guestPlans.headers.get('cache-control') ?? '';
  const privateCache = signedPlans.headers.get('cache-control') ?? '';
  check(
    'public pages keep security headers and split guest from signed-in caches',
    publicHeaderNames.length === wanted.length &&
      /public, max-age=300/.test(publicCache) &&
      /private, no-store/.test(privateCache) &&
      signedPlansHtml.includes('You are on Cove Free.') &&
      !signedPlansHtml.includes('Create a free account') &&
      guestPlansHtml.includes('Skip to content'),
    `headers ${publicHeaderNames.length}/${wanted.length}, guest ${publicCache}, signed ${privateCache}`,
  );
}
