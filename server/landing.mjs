// The public home page. It is written on the server so a search engine and a
// slow phone both get the full text without running the app.
import { installer, page } from './pages.mjs';

const CSS = `
  a { text-decoration: none; }
  main { padding-top: 0; }
  .hero {
    display: grid; gap: 2.5rem; padding: 1.5rem 0 3rem;
    grid-template-columns: 1fr;
  }
  @media (min-width: 900px) {
    .hero { grid-template-columns: 1.1fr 0.9fr; align-items: center; gap: 4rem; padding: 2.5rem 0 4rem; }
  }
  .eyebrow {
    display: inline-flex; align-items: center; gap: 0.5rem;
    font-size: 0.78rem; letter-spacing: 0.08em; text-transform: uppercase;
    color: #5eead4; margin: 0 0 1rem;
  }
  .eyebrow::before { content: ''; width: 18px; height: 1px; background: #2dd4bf; opacity: 0.7; }
  .hero h1 {
    margin: 0; font-size: clamp(2.3rem, 5.4vw, 3.6rem); line-height: 1.06;
    letter-spacing: -0.03em; max-width: 18ch; color: #f8fafc;
  }
  .hero h1 em { font-style: normal; color: #5eead4; }
  .hero .lede { margin: 1.25rem 0 0; max-width: 46ch; font-size: 1.08rem; line-height: 1.65; color: #9fb0c6; }
  .cta { display: flex; flex-wrap: wrap; align-items: center; gap: 0.65rem; margin: 2rem 0 0; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem;
    min-height: 48px; padding: 0 1.35rem; border-radius: 999px;
    font-size: 0.95rem; font-weight: 600; text-decoration: none; white-space: nowrap;
    border: 1px solid transparent; transition: background 0.15s, border-color 0.15s, color 0.15s;
  }
  .btn.primary { background: #3ee0bb; color: #05221b; }
  .btn.primary:hover { background: #6ceacb; }
  .btn.ghost { border-color: rgba(255,255,255,0.14); color: #e2e8f0; }
  .btn.ghost:hover { border-color: rgba(255,255,255,0.28); background: rgba(255,255,255,0.04); }
  .btn.soon { color: #6f8199; padding: 0 0.25rem; min-height: 40px; cursor: default; }
  @media (max-width: 420px) {
    .btn { min-height: 46px; font-size: 0.92rem; padding: 0 1.15rem; }
  }
  .hint { margin: 0.9rem 0 0; font-size: 0.85rem; color: #6f8199; }
  .hint a { color: #8ea3bb; text-decoration: none; border-bottom: 1px solid rgba(255,255,255,0.12); }
  .hint a:hover { color: #5eead4; border-color: #2dd4bf; }

  /* A quiet preview instead of a box: three lines of a chat and a voice row. */
  .preview { display: grid; gap: 0.55rem; }
  .line { display: flex; gap: 0.7rem; align-items: flex-start; }
  .dot {
    width: 30px; height: 30px; flex: 0 0 30px; border-radius: 50%;
    background: rgba(94,234,212,0.16); color: #5eead4;
    display: grid; place-items: center; font-size: 0.72rem; font-weight: 700;
  }
  .line .who { font-size: 0.8rem; color: #cbd5e1; font-weight: 600; }
  .line .said { font-size: 0.9rem; color: #8b9cb2; line-height: 1.45; }
  .voice {
    display: flex; align-items: center; gap: 0.55rem; margin-top: 1.1rem;
    padding-top: 1.1rem; border-top: 1px solid rgba(255,255,255,0.06);
    font-size: 0.85rem; color: #9fb0c6;
  }
  .pulse { width: 8px; height: 8px; border-radius: 50%; background: #3ee0bb; box-shadow: 0 0 0 4px rgba(62,224,187,0.16); }

  section { padding: 3rem 0; border-top: 1px solid rgba(255,255,255,0.055); }
  @media (min-width: 900px) { section { padding: 4rem 0; } }
  .section-head { max-width: 60ch; }
  .section-head h2 { margin: 0; font-size: clamp(1.5rem, 3vw, 2rem); letter-spacing: -0.02em; color: #f8fafc; }
  .section-head p { margin: 0.6rem 0 0; color: #8b9cb2; }

  .facts { display: grid; gap: 0; margin-top: 2rem; grid-template-columns: 1fr; }
  @media (min-width: 720px) { .facts { grid-template-columns: 1fr 1fr; column-gap: 3rem; } }
  .fact { padding: 1.1rem 0; border-top: 1px solid rgba(255,255,255,0.055); }
  .fact h3 { margin: 0 0 0.3rem; font-size: 0.98rem; color: #f1f5f9; font-weight: 600; }
  .fact p { margin: 0; font-size: 0.92rem; line-height: 1.55; color: #8b9cb2; }

  .table-wrap { margin: 2rem 0 0; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 0.93rem; min-width: 36rem; }
  th, td { text-align: left; padding: 0.85rem 0.75rem; border-bottom: 1px solid rgba(255,255,255,0.055); }
  th { font-size: 0.78rem; letter-spacing: 0.06em; text-transform: uppercase; color: #6f8199; font-weight: 600; }
  th:first-child, td:first-child { padding-left: 0.25rem; }
  td:first-child { color: #b6c4d6; }
  td.yes { color: #5eead4; }
  td.no { color: #8494a8; }
  .fine { margin: 0.9rem 0 0; font-size: 0.8rem; color: #6f8199; }

  .download {
    display: grid; gap: 1.5rem; align-items: center; padding: 3rem 0;
    border-top: 1px solid rgba(255,255,255,0.055);
  }
  @media (min-width: 900px) { .download { grid-template-columns: 1.2fr 1fr; gap: 3rem; } }
  .download h2 { margin: 0; font-size: clamp(1.5rem, 3vw, 2rem); letter-spacing: -0.02em; color: #f8fafc; }
  .download p { margin: 0.6rem 0 0; color: #8b9cb2; max-width: 46ch; }

  details { border-top: 1px solid rgba(255,255,255,0.055); padding: 1rem 0; }
  details:last-of-type { border-bottom: 1px solid rgba(255,255,255,0.055); }
  summary {
    cursor: pointer; font-weight: 600; color: #eef2f7; list-style: none;
    display: flex; align-items: center; justify-content: space-between; gap: 1rem;
  }
  summary::-webkit-details-marker { display: none; }
  summary::after { content: '+'; color: #5eead4; font-weight: 400; font-size: 1.1rem; }
  details[open] summary::after { content: '−'; }
  details p { margin: 0.7rem 0 0; color: #8b9cb2; max-width: 68ch; line-height: 1.65; }

  .help { display: flex; flex-wrap: wrap; gap: 0.6rem; margin-top: 1.5rem; }
  .help a {
    display: inline-flex; align-items: center; min-height: 42px; padding: 0 1rem;
    border-radius: 999px; border: 1px solid rgba(255,255,255,0.12);
    color: #dbe4ee; font-size: 0.9rem; text-decoration: none;
  }
  .help a:hover { border-color: #2dd4bf; color: #5eead4; }
  .close-note { margin: 2rem 0 0; font-size: 0.83rem; color: #6b7c92; max-width: 70ch; line-height: 1.6; }
  .close-note a { color: #8ea3bb; text-decoration: none; border-bottom: 1px solid rgba(255,255,255,0.12); }
`;

const BODY = `
      <main>
        <section class="hero" style="border-top:0;">
          <div>
            <p class="eyebrow">Free and open source</p>
            <h1>Voice and chat that <em>feels light</em>.</h1>
            <p class="lede">
              A small room for friends and teams. It opens in a browser, works on a
              phone, and runs on one cheap server. No Nitro, no ID checks, no heavy
              client.
            </p>
            <div class="cta">
              <a class="btn primary" href="/app">Open Cove</a>
              <a class="btn ghost" href="https://github.com/btwfrost/cove/raw/main/desktop/builds/__EXE__">Download for Windows</a>
              <span class="btn soon" aria-disabled="true">macOS soon</span>
            </div>
            <p class="hint">
              Free for everyone. The code is on <a href="https://github.com/btwfrost/cove">GitHub</a> under the MIT licence.
            </p>
          </div>
          <div class="preview" aria-hidden="true">
            <div class="line">
              <span class="dot">AI</span>
              <span>
                <span class="who">alex</span><br />
                <span class="said">Call in five? I made a room.</span>
              </span>
            </div>
            <div class="line">
              <span class="dot">RM</span>
              <span>
                <span class="who">rin</span><br />
                <span class="said">Joining. The audio started before I let go of the mouse.</span>
              </span>
            </div>
            <div class="voice"><span class="pulse"></span> 3 in Lounge · peer to peer</div>
          </div>
        </section>

        <section>
          <div class="section-head">
            <h2>Built for small groups</h2>
            <p>The parts people use every day, without the parts that cost money.</p>
          </div>
          <div class="facts">
            <div class="fact">
              <h3>Voice in one click</h3>
              <p>Audio goes straight between browsers. No bot, no waiting room, no
              per-minute bill. Screen share and calls in direct messages work too.</p>
            </div>
            <div class="fact">
              <h3>One app to host</h3>
              <p>One Node process and one Postgres database. Fluxer needs about 25
              services and Stoat about 15. Cove runs on a single small machine.</p>
            </div>
            <div class="fact">
              <h3>Private by default</h3>
              <p>No phone number, no ID scan, no ad tracking. Pictures and clips live
              in your own database, and you can delete your account in the app.</p>
            </div>
            <div class="fact">
              <h3>Real server tools</h3>
              <p>Roles, per-channel permissions, folders, invites, slow mode, threads,
              message search, reports and an audit trail for the owner.</p>
            </div>
            <div class="fact">
              <h3>Made for a phone</h3>
              <p>The same app fits a 390 px screen: large tap targets, 16 px fields so
              the page does not zoom, and a message box clear of the home bar.</p>
            </div>
            <div class="fact">
              <h3>GIFs, pictures and clips</h3>
              <p>Search Giphy or pick a trending GIF. It sends as a picture, not a
              link. Pictures and short MP4 or WebM clips send the same way.</p>
            </div>
          </div>
        </section>

        <section>
          <div class="section-head">
            <h2>Cove next to the others</h2>
            <p>Checked by hand in December 2026. Tell us if a line is wrong.</p>
          </div>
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
        </section>

        <section class="download" id="download" style="border-bottom:0;">
          <div>
            <h2>Get the Windows app</h2>
            <p>Windows 10 or 11, 64-bit, about __MB__ MB. One installer, then the app
            updates itself, so you never download a second file.</p>
          </div>
          <div>
            <div class="cta" style="margin-top:0;">
              <a class="btn primary" href="https://github.com/btwfrost/cove/raw/main/desktop/builds/__EXE__">Download</a>
              <a class="btn ghost" href="/download">Install notes</a>
            </div>
            <p class="hint">macOS comes next. Until it is signed and tested, use Cove in
            Safari or Chrome on a Mac.</p>
          </div>
        </section>

        <section>
          <div class="section-head"><h2>Questions people ask</h2></div>
          <div style="margin-top:1rem;">
            <details>
              <summary>Is Cove really free?</summary>
              <p>Yes. There is no paid tier and no Nitro. Voice is peer to peer, so a call
              costs the server almost nothing. The code is MIT, so you can run your own copy.</p>
            </details>
            <details>
              <summary>How is this different from Discord?</summary>
              <p>Discord is a big company product with ads and Nitro. Cove is one small open
              source app: no phone number, no tracking, no heavy client, and you can host it
              yourself.</p>
            </details>
            <details>
              <summary>How is it different from Fluxer and Stoat?</summary>
              <p>Both are good projects with far more services to run. Cove aims at the same
              chat and voice basics with one app and one database, so a small group can host
              it on a cheap machine and keep it fast.</p>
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
          </div>
        </section>

        <section>
          <div class="section-head">
            <h2>Help and reports</h2>
            <p>Something broken, or someone to report? Use one of these.</p>
          </div>
          <div class="help">
            <a href="/contact">Support</a>
            <a href="/contact">Report a problem</a>
            <a href="/faq">Questions and answers</a>
            <a href="/status">Status</a>
            <a href="https://github.com/btwfrost/cove">GitHub</a>
          </div>
          <p class="close-note">
            Read the <a href="/rules">rules</a>, <a href="/terms">terms</a> and
            <a href="/privacy">privacy note</a> before you join.
          </p>
        </section>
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
