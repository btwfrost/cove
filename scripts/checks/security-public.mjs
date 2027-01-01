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
    'x-permitted-cross-domain-policies',
    'origin-agent-cluster',
  ];
  const present = wanted.filter((name) => home.headers.get(name));
  check(`security headers on / (${present.length}/${wanted.length})`, present.length === wanted.length, wanted.filter((name) => !home.headers.get(name)).join(', '));
  check(
    'browser isolation headers are set',
    home.headers.get('x-permitted-cross-domain-policies') === 'none' &&
      home.headers.get('origin-agent-cluster') === '?1',
    `x-permitted-cross-domain-policies=${home.headers.get('x-permitted-cross-domain-policies')} origin-agent-cluster=${home.headers.get('origin-agent-cluster')}`,
  );

  const credentialPaths = [
    '/api/auth/login',
    '/api/auth/register',
    '/api/auth/2fa',
    '/api/auth/logout',
    '/api/auth/verify-email',
    '/api/auth/resend-code',
    '/api/auth/forgot-password',
    '/api/auth/reset-password',
    '/api/auth/recovery',
    '/api/Auth/Login',
  ];
  const credentialFailures = [];
  for (const route of credentialPaths) {
    const missing = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    await missing.arrayBuffer();
    const foreign = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://learnmath.top' },
      body: '{}',
    });
    await foreign.arrayBuffer();
    if (missing.status !== 403 || foreign.status !== 403) {
      credentialFailures.push(`${route}:${missing.status}/${foreign.status}`);
    }
  }
  check(
    `credential routes require a same-origin Origin header (${credentialPaths.length} routes)`,
    credentialFailures.length === 0,
    credentialFailures.join(' '),
  );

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
  const securityTxt = await fetch(`${base}/.well-known/security.txt`);
  const securityTxtBody = await securityTxt.text();
  const expires = /^Expires: (.+)$/m.exec(securityTxtBody)?.[1] ?? '';
  check(
    'security.txt lists the contact, future expiry and policy',
    securityTxt.status === 200 &&
      /text\/plain/.test(securityTxt.headers.get('content-type') ?? '') &&
      securityTxtBody.includes(`Contact: mailto:`) &&
      Date.parse(expires) > Date.now() &&
      securityTxtBody.includes(`Canonical: ${base}/.well-known/security.txt`) &&
      securityTxtBody.includes('Policy: https://github.com/btwfrost/cove/blob/main/SECURITY.md'),
    securityTxtBody.slice(0, 200),
  );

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
