// The public home page. It is written on the server so a search engine and a
// slow phone both get the full text without running the app.
import { installer, page } from './pages.mjs';

const CSS = `
  .hero { padding: 3rem 0 1rem; }
  .hero h1 { font-size: clamp(2rem, 6vw, 3.2rem); max-width: 20ch; }
  .hero .lede { max-width: 44ch; font-size: 1.15rem; }
  .cta { display: flex; flex-wrap: wrap; gap: 0.75rem; margin: 1.75rem 0 0.5rem; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem;
    min-height: 46px; padding: 0.7rem 1.15rem; border-radius: 12px;
    font-weight: 650; text-decoration: none; border: 1px solid transparent;
  }
  .btn.primary { background: #3ee0bb; color: #07120f; }
  .btn.primary:hover { background: #6ceacb; color: #07120f; }
  .btn.ghost { border-color: #2a3648; color: #e2e8f0; background: #0e131d; }
  .btn.ghost:hover { border-color: #3ee0bb; color: #f8fafc; }
  .btn.soon { border-color: #1b2433; color: #7c8aa0; background: #0b0f17; cursor: default; }
  .small { font-size: 0.85rem; color: #7c8aa0; }
  .grid { display: grid; gap: 0.9rem; grid-template-columns: 1fr; margin: 1.25rem 0 0; }
  @media (min-width: 640px) { .grid { grid-template-columns: 1fr 1fr; } }
  .feature { border: 1px solid #1b2433; border-radius: 14px; padding: 1rem 1.1rem; background: #0e131d; }
  .feature h3 { margin: 0 0 0.35rem; font-size: 1rem; color: #f8fafc; }
  .feature p { margin: 0; font-size: 0.95rem; color: #a9b6c8; }
  .table-wrap { overflow-x: auto; margin: 1.25rem 0; }
  table { width: 100%; border-collapse: collapse; font-size: 0.92rem; min-width: 34rem; }
  th, td { text-align: left; padding: 0.6rem 0.7rem; border-bottom: 1px solid #1b2433; }
  th { color: #f8fafc; font-weight: 650; }
  td:first-child { color: #94a3b8; }
  td.yes { color: #5eead4; }
  td.no { color: #94a3b8; }
  details { border: 1px solid #1b2433; border-radius: 12px; padding: 0.8rem 1rem; background: #0e131d; margin: 0.6rem 0; }
  summary { cursor: pointer; font-weight: 600; color: #f8fafc; }
  details p { margin: 0.6rem 0 0; }
  .download { border: 1px solid #1b2433; border-radius: 16px; padding: 1.25rem; background: #0e131d; margin: 1.5rem 0; }
  .download h2 { margin-top: 0; }
  .badge { display: inline-block; font-size: 0.75rem; padding: 0.15rem 0.5rem; border-radius: 999px; background: #1b2433; color: #a9b6c8; }
`;

const BODY = `
      <main>
        <section class="hero">
          <p class="badge">Free · Open source · No phone number</p>
          <h1>Voice and chat that feels light.</h1>
          <p class="lede">
            Cove is a small chat and voice app for friends and small teams. It opens in a
            browser, works on a phone, and runs on one cheap server. No Nitro, no ID checks,
            no 300 MB client.
          </p>
          <div class="cta">
            <a class="btn primary" href="/app">Open Cove in your browser</a>
            <a class="btn ghost" href="/download">Download for Windows</a>
            <span class="btn soon" aria-disabled="true">macOS — coming soon</span>
          </div>
          <p class="small">Free to use. The source is on GitHub under the MIT licence.</p>
        </section>

        <h2>Why people pick Cove</h2>
        <div class="grid">
          <div class="feature">
            <h3>Voice that starts in one click</h3>
            <p>Audio goes straight between browsers. No per-minute bill, no bot to add, no
            waiting room. Screen share and calls in direct messages are built in.</p>
          </div>
          <div class="feature">
            <h3>Small enough to self-host</h3>
            <p>One Node app and one Postgres database. Fluxer needs about 25 services and
            Stoat about 15. Cove runs on a single small machine.</p>
          </div>
          <div class="feature">
            <h3>Private by default</h3>
            <p>No phone number, no ID scan, no ad tracking. Pictures and clips live in your
            own database, and you can delete your account in the app.</p>
          </div>
          <div class="feature">
            <h3>Real server tools</h3>
            <p>Roles, per-channel permissions, categories, invites, slow mode, threads,
            message search, reports and an audit trail for the owner.</p>
          </div>
          <div class="feature">
            <h3>Works on the phone</h3>
            <p>The same app fits a 390 px screen: big tap targets, 16 px fields so the page
            does not zoom, and a composer that clears the home bar.</p>
          </div>
          <div class="feature">
            <h3>GIFs, pictures and clips</h3>
            <p>Search Giphy or pick a trending GIF. It sends as a picture, not a link.
            Pictures and short MP4 or WebM clips send the same way.</p>
          </div>
        </div>

        <h2>Cove next to the others</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>What matters</th><th>Cove</th><th>Discord</th><th>Fluxer</th><th>Stoat</th></tr>
            </thead>
            <tbody>
              <tr><td>Free core features</td><td class="yes">Yes</td><td class="yes">Yes</td><td class="yes">Yes</td><td class="yes">Yes</td></tr>
              <tr><td>Open source</td><td class="yes">MIT</td><td class="no">No</td><td class="yes">AGPL</td><td class="yes">Yes</td></tr>
              <tr><td>Self-host on one small server</td><td class="yes">Yes</td><td class="no">No</td><td class="no">~25 services</td><td class="no">~15 services</td></tr>
              <tr><td>No phone number or ID</td><td class="yes">Yes</td><td class="no">Sometimes asks</td><td class="yes">Yes</td><td class="yes">Yes</td></tr>
              <tr><td>Voice without a media server bill</td><td class="yes">Peer to peer</td><td class="no">Their servers</td><td class="no">LiveKit</td><td class="no">LiveKit</td></tr>
              <tr><td>Works in a phone browser</td><td class="yes">Yes</td><td class="yes">Yes</td><td class="yes">Yes</td><td class="yes">Yes</td></tr>
              <tr><td>Windows app that updates itself</td><td class="yes">Yes</td><td class="yes">Yes</td><td class="yes">Yes</td><td class="yes">Yes</td></tr>
              <tr><td>Per-channel role permissions</td><td class="yes">Yes</td><td class="yes">Yes</td><td class="yes">Yes</td><td class="yes">Yes</td></tr>
            </tbody>
          </table>
        </div>
        <p class="small">Checked by hand in December 2026. Tell us if a line is wrong and we will fix it.</p>

        <section class="download" id="download">
          <h2>Get the app</h2>
          <p>
            Windows 10 or 11, 64-bit. One installer, about __MB__ MB. After that the app
            updates itself, so you never download a second file.
          </p>
          <div class="cta">
            <a class="btn primary" href="https://github.com/btwfrost/cove/raw/main/desktop/builds/__EXE__">Download for Windows</a>
            <a class="btn ghost" href="/download">Install notes</a>
            <span class="btn soon" aria-disabled="true">macOS — coming soon</span>
          </div>
          <p class="small">
            The macOS build is next. Until it is signed and tested, use Cove in Safari or
            Chrome on a Mac. No download needed.
          </p>
        </section>

        <h2>Questions people ask</h2>
        <details>
          <summary>Is Cove really free?</summary>
          <p>Yes. There is no paid tier and no Nitro. Voice is peer to peer, so a call costs
          the server almost nothing. The code is MIT, so you can run your own copy.</p>
        </details>
        <details>
          <summary>How is this different from Discord?</summary>
          <p>Discord is a big company product with ads and Nitro. Cove is one small open
          source app: no phone number, no tracking, no client that eats a gigabyte, and you
          can host it yourself.</p>
        </details>
        <details>
          <summary>How is it different from Fluxer and Stoat?</summary>
          <p>Both are good projects with far more services to run. Cove aims at the same
          chat and voice basics with one app and one database, so a small group can host it
          on a cheap machine and keep it fast.</p>
        </details>
        <details>
          <summary>Do you record calls?</summary>
          <p>No. Audio goes between the browsers. The server only helps the two sides find
          each other.</p>
        </details>
        <details>
          <summary>Can I delete my account?</summary>
          <p>Yes, in Account settings. Your messages and pictures go with it.</p>
        </details>

        <h2>Help and reports</h2>
        <p>
          Something broken? Use the <a href="/contact">contact form</a> and pick Support.
          To report a person or a message, use the report button in the app, or the same
          form. The <a href="/faq">questions page</a> has longer answers, and
          <a href="/status">status</a> shows whether the service is up.
        </p>
        <p class="small">
          Read the <a href="/rules">rules</a>, <a href="/terms">terms</a> and
          <a href="/privacy">privacy note</a> before you join.
        </p>
      </main>`;

const JSON_LD = JSON.stringify(
  {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        name: 'Cove',
        url: 'https://covevoice.com/',
        potentialAction: {
          '@type': 'SearchAction',
          target: 'https://covevoice.com/?q={search_term_string}',
          'query-input': 'required name=search_term_string',
        },
      },
      {
        '@type': 'Organization',
        name: 'Cove',
        url: 'https://covevoice.com/',
        logo: 'https://covevoice.com/icon-512.png',
        sameAs: ['https://github.com/btwfrost/cove'],
      },
      {
        '@type': 'SoftwareApplication',
        name: 'Cove',
        applicationCategory: 'CommunicationApplication',
        operatingSystem: 'Windows, macOS, Web',
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      },
    ],
  },
  null,
  2,
).replace(/</g, '\\u003c');

/** The page a visitor sees at `/` before they sign in. */
export function landingPage() {
  const build = installer();
  return page({
    path: '/',
    title: 'Cove — free voice and chat, open source and light',
    description:
      'Cove is a free, open source chat and voice app. One small server, no phone number, no Nitro, voice in one click, and a Windows app that updates itself.',
    body: BODY.replace(/__EXE__/g, build.file).replace(/__MB__/g, String(build.mb)),
    jsonLd: JSON_LD,
    css: CSS,
  });
}
