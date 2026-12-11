/**
 * Ask Bing, Yandex and the rest of the IndexNow network to read the site now.
 * Google has no such API: its sitemap and Search Console do the same job.
 * Run with: node scripts/indexnow.mjs
 */
const HOST = 'https://covevoice.com';
const key = (await import('node:fs')).readdirSync('public').find((name) => /^[a-f0-9]{32}\.txt$/.test(name));
if (!key) {
  console.error('No IndexNow key file in public/.');
  process.exit(1);
}
const keyValue = key.replace('.txt', '');

const sitemap = await fetch(`${HOST}/sitemap.xml`).then((r) => r.text());
const urlList = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
if (!urlList.length) {
  console.error('The sitemap has no addresses.');
  process.exit(1);
}

const res = await fetch('https://api.indexnow.org/indexnow', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({
    host: new URL(HOST).host,
    key: keyValue,
    keyLocation: `${HOST}/${key}`,
    urlList,
  }),
});
console.log(`IndexNow answered ${res.status} for ${urlList.length} addresses.`);
if (res.status !== 200 && res.status !== 202) console.log((await res.text()).slice(0, 300));
