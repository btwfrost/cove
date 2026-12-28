// The public home page. It is written on the server so a search engine and a
// slow phone both get the full text without running the app.
//
// Design notes, kept here so the next edit does not undo them:
// - one promise in the first screen, two actions, one real screenshot;
// - the rows below argue in plain sentences, not slogans;
// - every number on this page is a real limit from the server or the README;
// - no web font and no app code: the whole page is HTML and one inline
//   stylesheet, plus one deferred Umami analytics script, so it paints in one
//   round trip.
import { HOME_FAQ_ITEMS, RUST_PREVIEW, installer, page } from './pages.mjs';
import { PUBLIC_HOST, PUBLIC_ORIGIN, SUPPORT_EMAIL } from './instance.mjs';
import { regionBlurb, regionList, regionSentence } from './regions.mjs';

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function plainText(html) {
  return String(html).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function homeFaqHtml() {
  return HOME_FAQ_ITEMS.map((item) =>
    [
      '          <details>',
      `            <summary>${escapeHtml(item.q)}</summary>`,
      ...item.a.map((text) => `            <p>\n              ${text}\n            </p>`),
      '          </details>',
    ].join('\n'),
  ).join('\n');
}

const CSS = `
  /* ---------------------------------------------------------------- palette */
  :root {
    --ink: #05080e;
    --panel: #0b111b;
    --panel-2: #111a27;
    --line: rgba(255, 255, 255, 0.075);
    --line-strong: rgba(255, 255, 255, 0.13);
    --text: #edf4fc;
    --muted: #93a4ba;
    --mint: #ffb020;
    --mint-hi: #ffd45c;
    --mint-ink: #08111b;
  }
  main {
    padding: 0 0 1rem;
    width: min(72rem, 100% - 2.5rem);
    margin: 0 auto;
  }
  body { background: #05080e; }
  ::selection { background: rgba(255,176,32,0.5); color: #fff; }
  a { text-decoration: none; }
  img { max-width: 100%; }
  .l-skip {
    position: absolute; left: -9999px; top: 0; z-index: 100;
    background: var(--mint); color: var(--mint-ink); padding: 0.75rem 1rem;
    border-radius: 0 0 10px 0; font-weight: 650;
  }
  .l-skip:focus { left: 0; }
  main a:focus-visible, main summary:focus-visible, .l-bar a:focus-visible,
  .l-foot a:focus-visible {
    outline: 2px solid #3ee6ff; outline-offset: 3px; border-radius: 8px;
  }

  /* ------------------------------------------------------------------ bar */
  header.l-bar {
    width: 100%; margin: 0; padding: 0; display: block;
    position: sticky; top: 0; z-index: 40;
    background: rgba(17, 18, 20, 0.92);
    -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
    border-bottom: 1px solid var(--line, rgba(255,255,255,0.075));
  }
  .l-bar-in {
    width: min(72rem, 100% - 2.5rem); margin: 0 auto;
    display: flex; align-items: center; gap: 1rem; min-height: 68px;
  }
  .l-brand {
    display: inline-flex; align-items: center; gap: 0.6rem;
    color: #f7fbff; font-weight: 700; letter-spacing: -0.015em; font-size: 1.05rem;
    min-height: 44px;
  }
  .l-brand img { width: 30px; height: 30px; display: block; }
  .l-nav { display: flex; align-items: center; gap: 0.15rem; margin-left: 1.25rem; }
  /* No app script on this page, so the small screen keeps the two ways in and
     drops the section links, which are reachable by scrolling anyway. */
  @media (max-width: 1120px) { .l-nav { display: none; } }
  .l-nav a {
    color: #93a4ba; padding: 0.55rem 0.7rem; border-radius: 8px;
    font-size: 0.92rem; min-height: 40px; display: inline-flex; align-items: center;
  }
  .l-nav a:hover { color: #edf4fc; background: rgba(255,255,255,0.05); }
  .l-bar-cta { margin-left: auto; display: flex; align-items: center; gap: 0.4rem; }
  .l-signin {
    color: #d7e2ee; font-size: 0.92rem; padding: 0.6rem 0.6rem;
    min-height: 44px; display: inline-flex; align-items: center; border-radius: 8px;
  }
  .l-signin:hover { color: #fff; background: rgba(255,255,255,0.05); }
  /* Keep the phone bar to the logo and one clear action. Donate and sign in
     stay in the hero, so the header does not crush four items into one row. */
  @media (max-width: 560px) {
    .l-signin { display: none; }
    .l-bar-in { min-height: 60px; gap: 0.5rem; }
    .l-brand { gap: 0.45rem; font-size: 1rem; }
    .l-brand img { width: 28px; height: 28px; }
  }

  /* --------------------------------------------------------------- buttons */
  .l-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem;
    min-height: 50px; padding: 0 1.4rem; border-radius: 5px;
    font-size: 0.98rem; font-weight: 650; letter-spacing: -0.005em;
    white-space: nowrap; max-width: 100%;
    border: 1px solid transparent; color: var(--text);
    transition: background 0.16s ease, border-color 0.16s ease, transform 0.16s ease;
  }
  .l-btn:active { transform: translateY(1px); }
  .l-btn-primary { background: var(--mint); color: var(--mint-ink); }
  .l-btn-primary:hover { background: var(--mint-hi); }
  .l-btn-ghost { border-color: var(--line-strong); background: rgba(255,255,255,0.02); }
  .l-btn-ghost:hover { border-color: rgba(255,255,255,0.3); background: rgba(255,255,255,0.05); }
  .l-btn-sm { min-height: 44px; padding: 0 1.05rem; font-size: 0.9rem; border-radius: 5px; }
  @media (max-width: 420px) {
    .l-btn-sm { padding: 0 0.85rem; font-size: 0.85rem; }
    .l-bar-in { width: min(72rem, 100% - 1.5rem); }
  }

  /* ------------------------------------------------------------------ hero */
  main > section { border-top: 1px solid var(--line); }
  .l-hero {
    border-top: 0 !important;
    display: grid; gap: 2.25rem;
    padding: clamp(2rem, 5vw, 3.75rem) 0 clamp(2rem, 5vw, 3rem);
  }
  @media (min-width: 960px) {
    .l-hero { grid-template-columns: minmax(0, 1fr) minmax(0, 1.02fr); gap: 3.5rem; align-items: center; }
  }
  .l-eyebrow {
    display: inline-flex; align-items: center; gap: 0.5rem; margin: 0 0 1.15rem;
    font-size: 0.78rem; letter-spacing: 0.1em; text-transform: uppercase;
    color: #3ee6ff; font-weight: 600;
  }
  .l-pip {
    width: 6px; height: 6px; border-radius: 50%; background: var(--mint);
    box-shadow: 0 0 0 4px rgba(255, 176, 32, 0.14);
  }
  .l-h1, .hero h1 {
    margin: 0; color: #edf4fc;
    font-size: clamp(2.15rem, 5.6vw, 3.85rem); line-height: 1.04;
    letter-spacing: -0.035em; font-weight: 720; max-width: 15ch;
    text-wrap: balance;
  }
  .l-h1 em, .hero h1 em { font-style: normal; color: var(--mint); }
  .l-lede {
    margin: 1.15rem 0 0; max-width: 44ch; color: var(--muted);
    font-size: clamp(1rem, 1.6vw, 1.1rem); line-height: 1.62;
  }
  .l-cta { display: flex; flex-wrap: wrap; gap: 0.6rem; margin: 1.9rem 0 0; }
  .l-cta .l-btn { flex: 1 1 auto; }
  @media (min-width: 480px) { .l-cta .l-btn { flex: 0 0 auto; } }
  .l-trust {
    list-style: none; padding: 0; margin: 1.35rem 0 0;
    display: flex; flex-wrap: wrap; gap: 0.4rem 1.1rem;
    font-size: 0.87rem; color: #7d8ea5;
  }
  .l-trust li { display: inline-flex; align-items: center; gap: 0.4rem; }
  .l-trust li::before {
    content: "✓"; width: 15px; height: 15px; border-radius: 50%;
    background: rgba(255,176,32,0.16); color: #ffe0ad;
    box-shadow: inset 0 0 0 1px rgba(255,176,32,0.4);
    display: inline-grid; place-items: center; flex: 0 0 auto;
    font-size: 0.58rem; line-height: 1;
  }

  /* -------------------------------------------------------------- the shot */
  .l-shot { margin: 0; display: grid; gap: 0.7rem; }
  .l-frame {
    position: relative; border-radius: 16px; overflow: hidden;
    border: 1px solid var(--line-strong); background: var(--panel);
    box-shadow: 0 30px 80px -40px rgba(0,0,0,0.9), 0 0 0 1px rgba(0,0,0,0.35);
  }
  .l-frame::after {
    content: ""; position: absolute; inset: 0; pointer-events: none;
    border-radius: 16px; box-shadow: inset 0 1px 0 rgba(255,255,255,0.06);
  }
  .l-shot-bar {
    display: flex; align-items: center; gap: 0.55rem;
    padding: 0.6rem 0.8rem; border-bottom: 1px solid var(--line);
    background: linear-gradient(180deg, #162131, #111a27);
    font-size: 0.78rem; color: #7d8ea5;
  }
  .l-shot-guild { color: #edf4fc; font-weight: 650; }
  .l-shot-chan { color: #7d8ea5; }
  .l-shot-voice {
    margin-left: auto; display: inline-flex; align-items: center; gap: 0.4rem;
    color: #d7e2ee; background: rgba(255,176,32,0.09);
    border: 1px solid rgba(255,176,32,0.22); border-radius: 999px;
    padding: 0.2rem 0.6rem; font-size: 0.72rem; white-space: nowrap;
  }
  .l-live { width: 6px; height: 6px; border-radius: 50%; background: var(--mint); }
  .l-frame img { display: block; width: 100%; height: auto; }
  .l-shot figcaption { font-size: 0.8rem; color: #7d8ea5; padding-left: 0.15rem; }
  /* On a phone the picture is the phone itself: no fake window bar, a rounded
     edge, and a width that keeps it shorter than two screens. */
  @media (max-width: 700px) {
    .l-frame { max-width: 21rem; margin: 0 auto; border-radius: 26px; }
    .l-frame::after { border-radius: 26px; }
    .l-shot-bar { display: none; }
    .l-shot figcaption { text-align: center; }
  }

  /* -------------------------------------------------------------- the strip */
  .l-strip { padding: 0 !important; border-top: 1px solid var(--line) !important; }
  .l-strip ul {
    list-style: none; margin: 0; padding: 0;
    display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  @media (min-width: 820px) { .l-strip ul { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
  @media (max-width: 819px) {
    .l-strip li:nth-child(odd) { border-left: 0; padding-left: 0; }
    .l-strip li:nth-child(n + 3) { border-top: 1px solid var(--line); }
  }
  .l-strip li {
    padding: 1.1rem 0.9rem 1.15rem; border-left: 1px solid var(--line);
  }
  .l-strip li:first-child { border-left: 0; padding-left: 0; }
  .l-strip b {
    display: block; color: #edf4fc; font-size: 1.12rem; letter-spacing: -0.015em;
    margin-bottom: 0.15rem;
  }
  .l-strip span { font-size: 0.82rem; color: #7d8ea5; }

  /* ---------------------------------------------------------------- places */
  .l-places { margin-top: 1.6rem; display: grid; gap: 0.6rem; }
  @media (min-width: 720px) { .l-places { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
  .l-places[data-count="1"] { grid-template-columns: minmax(0, 28rem); }
  .l-place {
    border: 1px solid var(--line); border-radius: 14px; padding: 1.1rem 1.15rem;
    background: linear-gradient(180deg, rgba(255,255,255,0.035), rgba(255,255,255,0.012));
  }
  .l-place b { display: block; color: #edf4fc; font-size: 1.02rem; letter-spacing: -0.01em; }
  .l-place span { display: block; margin-top: 0.3rem; color: var(--muted); font-size: 0.88rem; }
  .l-place em {
    display: inline-block; margin-top: 0.7rem; font-style: normal; font-size: 0.7rem;
    letter-spacing: 0.08em; text-transform: uppercase; color: #3ee6ff;
    border: 1px solid rgba(255,176,32,0.28); background: rgba(255,176,32,0.1);
    border-radius: 999px; padding: 0.18rem 0.5rem;
  }
  .l-place-foot { margin: 0.9rem 0 0; color: #7d8ea5; font-size: 0.86rem; }
  .l-place-foot a { color: #ffe0ad; border-bottom: 1px solid rgba(201,205,251,0.35); }
  .l-grow {
    margin: 1.15rem 0 0; padding: 1rem 1.15rem; max-width: 52rem;
    border: 1px solid rgba(255,176,32,0.26); border-left: 3px solid var(--mint);
    border-radius: 0 12px 12px 0; background: rgba(255,176,32,0.075);
    color: #93a4ba; font-size: 0.92rem; line-height: 1.62;
  }
  .l-grow strong { color: #edf4fc; }
  .l-grow a { color: #ffe0ad; border-bottom: 1px solid rgba(201,205,251,0.35); }

  /* ------------------------------------------------------------- community */
  .l-community-list {
    list-style: none; margin: 1.5rem 0 0; padding: 0;
    display: grid; gap: 0.7rem; grid-template-columns: 1fr;
  }
  @media (min-width: 720px) {
    .l-community-list { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  .l-community-card {
    display: block; height: 100%; padding: 1.15rem 1.2rem;
    border: 1px solid var(--line); border-radius: 14px;
    background: linear-gradient(180deg, rgba(255,255,255,0.035), rgba(255,255,255,0.012));
    transition: border-color 0.16s ease, background 0.16s ease;
  }
  .l-community-card:hover {
    border-color: rgba(255,176,32,0.4); background: rgba(255,176,32,0.06);
  }
  .l-community-card b {
    display: block; color: #edf4fc; font-size: 1.05rem; letter-spacing: -0.01em;
  }
  .l-community-card span {
    display: block; margin-top: 0.35rem; color: var(--muted); font-size: 0.9rem;
  }
  .l-community-card .l-check {
    display: inline-flex; align-items: center; justify-content: center;
    width: 16px; height: 16px; margin: 0 0 0 0.35rem; vertical-align: 2px;
    border-radius: 999px; background: #ffb020; color: #ffffff;
    font-size: 11px; font-weight: 800; line-height: 1;
  }
  .l-community-card em {
    display: inline-block; margin-top: 0.8rem; font-style: normal; font-size: 0.7rem;
    letter-spacing: 0.08em; text-transform: uppercase; color: #3ee6ff;
    border: 1px solid rgba(255,176,32,0.28); background: rgba(255,176,32,0.1);
    border-radius: 999px; padding: 0.18rem 0.5rem;
  }

  /* --------------------------------------------------------------- sections */
  .l-sec { padding: clamp(2.75rem, 5vw, 4rem) 0; }
  .l-label {
    margin: 0 0 0.85rem; font-size: 0.74rem; letter-spacing: 0.11em;
    text-transform: uppercase; color: #7d8ea5; font-weight: 650;
  }
  .l-h2 {
    margin: 0; color: #edf4fc; font-size: clamp(1.55rem, 3.2vw, 2.35rem);
    line-height: 1.14; letter-spacing: -0.028em; font-weight: 700; max-width: 28ch;
    text-wrap: balance;
  }
  .l-sub { margin: 0.75rem 0 0; color: var(--muted); max-width: 54ch; font-size: 1rem; line-height: 1.65; }

  .l-ledger { margin-top: 2rem; border-top: 1px solid var(--line); }
  .l-row {
    display: grid; gap: 0.5rem; padding: 1.6rem 0;
    border-bottom: 1px solid var(--line);
  }
  @media (min-width: 860px) {
    .l-row { grid-template-columns: 8.5rem minmax(0, 1fr) minmax(0, 1.15fr); gap: 2.25rem; align-items: start; }
  }
  .l-row h3 { margin: 0; font-size: 1.18rem; letter-spacing: -0.015em; color: #edf4fc; font-weight: 650; }
  .l-row p { margin: 0; color: var(--muted); line-height: 1.66; font-size: 0.96rem; }
  .l-row .l-label { margin: 0.2rem 0 0; }
  .l-row ul { margin: 0.85rem 0 0; padding: 0; list-style: none; display: grid; gap: 0.4rem; }
  .l-row ul li {
    color: #d7e2ee; font-size: 0.9rem; display: flex; gap: 0.55rem; align-items: flex-start;
  }
  .l-row ul li::before {
    content: "✓"; flex: 0 0 auto; width: 16px; height: 16px; margin-top: 0.14rem;
    border-radius: 4px; border: 1px solid rgba(255,176,32,0.45);
    background: rgba(255,176,32,0.14); color: #ffe0ad;
    display: grid; place-items: center; font-size: 0.62rem; line-height: 1;
  }

  /* --------------------------------------------------------------- features */
  .l-grid {
    margin-top: 1.9rem; display: grid; gap: 0.55rem;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 17rem), 1fr));
  }
  .l-card {
    border: 1px solid var(--line); border-radius: 12px; background: var(--panel);
    padding: 0.95rem 1rem; display: flex; gap: 0.7rem; align-items: flex-start;
  }
  .l-card b { display: block; font-size: 0.94rem; color: #edf4fc; font-weight: 620; }
  .l-card span { font-size: 0.84rem; color: #7d8ea5; display: block; margin-top: 0.15rem; }
  .l-tick {
    flex: 0 0 auto; width: 18px; height: 18px; margin-top: 0.12rem; border-radius: 50%;
    background: rgba(255,176,32,0.16); box-shadow: inset 0 0 0 1px rgba(255,176,32,0.4);
    display: grid; place-items: center; color: #ffe0ad; font-size: 0.62rem; line-height: 1;
  }
  .l-tick::after { content: "✓"; }

  /* ---------------------------------------------------------------- compare */
  .l-table-wrap { margin-top: 1.75rem; overflow-x: auto; border-radius: 12px; border: 1px solid var(--line); }
  .l-table { width: 100%; border-collapse: collapse; font-size: 0.89rem; min-width: 34rem; }
  .l-table th, .l-table td { text-align: left; padding: 0.8rem 0.85rem; border-bottom: 1px solid var(--line); }
  .l-table tr:last-child td { border-bottom: 0; }
  .l-table thead th {
    font-size: 0.72rem; letter-spacing: 0.09em; text-transform: uppercase;
    color: #7d8ea5; font-weight: 650; background: #0b111b; position: sticky; top: 0;
  }
  .l-table tbody th { font-weight: 500; color: #d7e2ee; }
  .l-table td { color: #93a4ba; }
  .l-table .is-cove { background: rgba(255,176,32,0.055); color: #ffe2b0; font-weight: 600; }
  .l-table thead .is-cove { color: #3ee6ff; }
  .l-fine { margin: 0.75rem 0 0; font-size: 0.79rem; color: #7d8ea5; }
  .l-swipe { display: none; margin: 1rem 0 0; font-size: 0.78rem; color: #7d8ea5; }
  @media (max-width: 640px) { .l-swipe { display: block; } }

  /* ------------------------------------------------------------------- free */
  .l-free {
    margin-top: 0; display: grid; gap: 1.5rem;
    border: 1px solid rgba(255,176,32,0.22); border-radius: 16px;
    background:
      radial-gradient(120% 140% at 0% 0%, rgba(255,176,32,0.10), transparent 55%),
      var(--panel);
    padding: clamp(1.4rem, 3vw, 2.2rem);
  }
  @media (min-width: 900px) { .l-free { grid-template-columns: 1.15fr 1fr; gap: 2.5rem; align-items: center; } }
  .l-free h2 { margin: 0; font-size: clamp(1.4rem, 2.8vw, 1.95rem); letter-spacing: -0.02em; color: #f8fcff; }
  .l-free p { margin: 0.7rem 0 0; color: #93a4ba; line-height: 1.65; max-width: 46ch; }
  .l-free ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.6rem; }
  .l-free li { display: flex; gap: 0.55rem; color: #d7e2ee; font-size: 0.92rem; }
  .l-free li::before {
    content: "✓"; flex: 0 0 auto; width: 17px; height: 17px; margin-top: 0.16rem;
    border-radius: 50%; background: rgba(255,176,32,0.18); color: #ffe0ad;
    box-shadow: inset 0 0 0 1px rgba(255,176,32,0.45);
    display: grid; place-items: center; font-size: 0.6rem; line-height: 1;
  }

  /* --------------------------------------------------------------- download */
  .l-dl {
    display: grid; gap: 1.5rem; align-items: center;
    border: 1px solid var(--line); border-radius: 16px; background: var(--panel-2);
    padding: clamp(1.4rem, 3vw, 2.2rem);
  }
  @media (min-width: 900px) { .l-dl { grid-template-columns: 1.3fr 1fr; gap: 2.5rem; } }
  .l-dl h2 { margin: 0; font-size: clamp(1.4rem, 2.8vw, 1.95rem); letter-spacing: -0.02em; color: #f8fcff; }
  .l-dl p { margin: 0.7rem 0 0; color: var(--muted); line-height: 1.65; max-width: 46ch; }
  .l-dl-actions { display: grid; gap: 0.55rem; }
  .l-dl-actions .l-btn { width: 100%; }
  .l-note { font-size: 0.79rem; color: #7d8ea5; margin: 0; }

  /* ------------------------------------------------------------------- rust */
  .l-rust-box {
    display: grid; gap: 2rem; align-items: center;
    border: 1px solid var(--line-strong); border-radius: 18px;
    background:
      radial-gradient(80% 130% at 0% 0%, rgba(255,176,32,0.18), transparent 55%),
      linear-gradient(180deg, #23252b, #0b111b);
    padding: clamp(1.4rem, 3.5vw, 2.6rem);
  }
  @media (min-width: 880px) { .l-rust-box { grid-template-columns: 1.15fr 0.85fr; gap: 2.5rem; } }
  .l-rust-box .l-sub { max-width: 48ch; }
  .l-rust-box .l-cta { margin-top: 1.35rem; }
  .l-rust-box .l-note { margin-top: 0.9rem; max-width: 46ch; line-height: 1.55; }
  .l-rust-facts { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.7rem; }
  .l-rust-facts li {
    background: rgba(17,18,20,0.55); border: 1px solid var(--line);
    border-radius: 12px; padding: 0.9rem 1rem;
  }
  .l-rust-facts b { display: block; color: #edf4fc; font-size: 1rem; letter-spacing: -0.01em; }
  .l-rust-facts span { display: block; margin-top: 0.15rem; color: #7d8ea5; font-size: 0.85rem; line-height: 1.5; }

  /* -------------------------------------------------------------------- faq */
  .l-faq { margin-top: 1.5rem; border-top: 1px solid var(--line); }
  .l-faq details { border-bottom: 1px solid var(--line); padding: 0; }
  .l-faq summary {
    cursor: pointer; list-style: none; min-height: 56px;
    display: flex; align-items: center; justify-content: space-between; gap: 1rem;
    padding: 1rem 0; font-weight: 620; color: #edf4fc; font-size: 1rem;
  }
  .l-faq summary::-webkit-details-marker { display: none; }
  .l-faq summary::after {
    content: "+"; color: var(--mint); font-weight: 400; font-size: 1.25rem; line-height: 1;
  }
  .l-faq details[open] summary::after { content: "−"; }
  .l-faq p { margin: 0 0 1.15rem; color: var(--muted); max-width: 68ch; line-height: 1.68; font-size: 0.95rem; }

  /* ------------------------------------------------------------------- end */
  .l-end { padding: clamp(2.5rem, 6vw, 4rem) 0 clamp(3rem, 7vw, 5rem); }
  .l-end-in {
    border: 1px solid var(--line-strong); border-radius: 18px;
    background:
      radial-gradient(90% 130% at 100% 0%, rgba(255,176,32,0.12), transparent 60%),
      linear-gradient(180deg, #111a27, #0b111b);
    padding: clamp(1.6rem, 4vw, 3rem);
    display: grid; gap: 1.3rem;
  }
  @media (min-width: 820px) { .l-end-in { grid-template-columns: 1fr auto; align-items: center; } }
  .l-end h2 { margin: 0; font-size: clamp(1.5rem, 3.2vw, 2.15rem); letter-spacing: -0.025em; color: #f8fcff; }
  .l-end p { margin: 0.6rem 0 0; color: #93a4ba; max-width: 44ch; }
  .l-end .l-cta { margin: 0; }

  /* ----------------------------------------------------------------- footer */
  footer.l-foot {
    width: 100%; margin: 0 auto; padding: 2.5rem 0 2rem;
    border-top: 1px solid var(--line, rgba(255,255,255,0.075));
    background: #0b111b;
  }
  .l-foot-top, .l-foot-bottom {
    width: min(72rem, 100% - 2.5rem); margin: 0 auto;
  }
  .l-foot-top { display: grid; gap: 2rem; }
  @media (min-width: 860px) { .l-foot-top { grid-template-columns: 1.1fr 2fr; gap: 3rem; } }
  .l-foot-brand p {
    margin: 0.85rem 0 0; color: #7d8ea5; font-size: 0.87rem; line-height: 1.6; max-width: 34ch;
  }
  .l-foot-cols { display: grid; gap: 1.75rem; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  @media (min-width: 620px) { .l-foot-cols { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
  .l-foot h2 {
    margin: 0 0 0.75rem; font-size: 0.74rem; letter-spacing: 0.11em;
    text-transform: uppercase; color: #7d8ea5; font-weight: 650;
  }
  .l-foot ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.1rem; }
  .l-foot a {
    color: #93a4ba; font-size: 0.89rem; min-height: 36px;
    display: inline-flex; align-items: center; text-decoration: none;
  }
  .l-foot a:hover { color: var(--mint-hi, #ffd45c); }
  .l-foot-note { margin: 0.4rem 0 0; font-size: 0.78rem; color: #80848e; line-height: 1.5; }
  .l-foot-bottom {
    margin-top: 2.25rem; padding-top: 1.15rem; border-top: 1px solid var(--line, rgba(255,255,255,0.075));
    display: flex; flex-wrap: wrap; gap: 0.4rem 1rem; align-items: center; justify-content: space-between;
  }
  .l-foot-bottom p { margin: 0; font-size: 0.81rem; color: #80848e; }
  .l-foot-made { color: #7d8ea5 !important; }

  /* ------------------------------------------------------------- Vanguard */
  /* The signed-out home page uses the same carbon HUD shell as the app and
     the sign-in screens: sharp corners, amber actions and cyan marks. */
  body {
    background-color: #05080e;
    background-image:
      radial-gradient(ellipse 72% 48% at 10% -6%, rgba(255,176,32,0.15), transparent 62%),
      radial-gradient(ellipse 56% 44% at 96% 4%, rgba(62,230,255,0.10), transparent 64%),
      repeating-linear-gradient(0deg, rgba(160,200,235,0.022) 0 1px, transparent 1px 46px),
      repeating-linear-gradient(90deg, rgba(160,200,235,0.022) 0 1px, transparent 1px 46px),
      linear-gradient(148deg, #05080e 0%, #09101a 46%, #101622 100%);
    background-attachment: fixed;
  }
  .l-brand, .l-btn, .l-h1, .l-h2, .l-strip b, .l-row h3, .l-free h2, .l-dl h2, .l-end h2,
  .l-table thead th, .l-place em, .l-community-card em {
    font-family: 'Bahnschrift', 'Segoe UI variable Display', 'Segoe UI', ui-sans-serif, system-ui, sans-serif;
  }
  .l-brand { text-transform: uppercase; letter-spacing: 0.18em; font-size: 1rem; }
  header.l-bar {
    background: rgba(7, 11, 18, 0.93);
    border-bottom: 1px solid rgba(255,176,32,0.2);
    box-shadow: inset 0 -1px 0 rgba(62,230,255,0.08);
  }
  .l-nav a, .l-signin { border-radius: 3px; }
  .l-nav a:hover, .l-signin:hover { background: rgba(62,230,255,0.07); }
  .l-btn { border-radius: 3px; letter-spacing: 0.02em; }
  .l-btn-primary { box-shadow: 0 14px 30px -18px rgba(255,176,32,0.9); }
  .l-btn-ghost { background: rgba(8,13,21,0.66); border-color: rgba(148,180,215,0.24); }
  .l-btn-ghost:hover { border-color: rgba(255,176,32,0.52); background: rgba(255,176,32,0.06); }
  .l-h1 em { text-shadow: 0 0 30px rgba(255,176,32,0.24); }
  .l-frame, .l-place, .l-community-card, .l-card, .l-table-wrap, .l-free, .l-rust-box, .l-end-in {
    border-radius: 4px;
    border-color: rgba(148,180,215,0.16);
    box-shadow: inset 0 1px 0 rgba(255,255,255,0.035), 0 18px 44px -30px rgba(0,0,0,0.95);
  }
  .l-frame { border: 1px solid rgba(255,176,32,0.34); background: #0b111b; }
  .l-frame::after { border-radius: 4px; box-shadow: inset 0 0 0 1px rgba(255,255,255,0.05); }
  .l-shot-bar {
    background: linear-gradient(180deg, #121b2a, #0a111c);
    border-bottom: 1px solid rgba(255,176,32,0.18);
  }
  .l-place, .l-community-card, .l-free, .l-rust-box, .l-end-in {
    background-image:
      repeating-linear-gradient(0deg, rgba(150,190,225,0.018) 0 1px, transparent 1px 36px),
      linear-gradient(160deg, rgba(17,26,39,0.94), rgba(8,13,21,0.96));
  }
  .l-community-card:hover { border-color: rgba(255,176,32,0.45); background-image: linear-gradient(160deg, rgba(255,176,32,0.07), rgba(8,13,21,0.96)); }
  .l-place em, .l-community-card em {
    border-radius: 2px; color: #9bf0ff;
    border-color: rgba(62,230,255,0.32); background: rgba(62,230,255,0.08);
  }
  .l-card {
    border-radius: 3px;
    background: linear-gradient(160deg, rgba(17,26,39,0.9), rgba(9,14,23,0.94));
    border-left: 2px solid rgba(255,176,32,0.38);
  }
  .l-grow { border-radius: 0 4px 4px 0; }
  .l-rust-box { border-top: 2px solid rgba(62,230,255,0.4); }
  .l-end-in { border-top: 2px solid rgba(255,176,32,0.45); }
  .l-table-wrap { background: rgba(8,13,21,0.74); }
  .l-table thead th {
    background: rgba(10,16,26,0.95); color: #93a8c0;
    font-size: 0.72rem; letter-spacing: 0.1em; text-transform: uppercase;
  }
  .l-table .is-cove { background: rgba(255,176,32,0.06); }
  .l-tick, .l-trust li::before, .l-free li::before, .l-community-card .l-check { border-radius: 1px; }
  footer.l-foot {
    background: #070c14;
    border-top: 1px solid rgba(255,176,32,0.16);
  }
  @media (max-width: 700px) {
    body { background-attachment: scroll; }
    header.l-bar { -webkit-backdrop-filter: none; backdrop-filter: none; }
    .l-frame, .l-frame::after { border-radius: 6px; }
  }

  @media (prefers-reduced-motion: reduce) {
    * { scroll-behavior: auto !important; transition: none !important; }
  }
`;

const BODY = `
      <a class="l-skip" href="#content">Skip to content</a>

      <section class="l-hero" id="content" tabindex="-1" aria-labelledby="hero-title">
        <div>
          <p class="l-eyebrow"><span class="l-pip"></span>Free hosted · Open source · No install</p>
          <h1 class="l-h1" id="hero-title">Chat and voice, <em>without the weight</em>.</h1>
          <p class="l-lede">
            A free Discord alternative for friends, clubs and small teams. Use Cove in
            your browser at ${PUBLIC_HOST}: no install and no server to run. Make a
            server, send one invite, and talk.
          </p>
          <div class="l-cta">
            <a class="l-btn l-btn-primary" href="/app?mode=register">Create your free account</a>
            <a class="l-btn l-btn-ghost" href="/app">Sign in</a>
            <a class="l-btn l-btn-ghost" href="#rust">Try Rust Preview</a>
          </div>
          <ul class="l-trust">
            <li>No phone number</li>
            <li>No ads</li>
            <li>Optional paid plans</li>
            <li>No server to run</li>
          </ul>
        </div>

        <figure class="l-shot">
          <div class="l-frame">
            <div class="l-shot-bar">
              <span class="l-shot-guild">Pinewood</span>
              <span class="l-shot-chan"># general</span>
              <span class="l-shot-voice"><span class="l-live"></span> Lounge is open</span>
            </div>
            <picture>
              <source media="(max-width: 700px)" srcset="/landing-app-phone.webp?v=3" width="760" height="1560" />
              <img
                src="/landing-app.webp?v=3"
                srcset="/landing-app-small.webp?v=3 760w, /landing-app.webp?v=3 1440w"
                sizes="(max-width: 959px) 92vw, 640px"
                width="1440" height="900" fetchpriority="high" decoding="async"
                alt="The Cove app on a desktop: a server called Pinewood with text channels and a voice room, a conversation between four friends in #general, and the list of members online on the right."
              />
            </picture>
          </div>
          <figcaption>A real Cove server: channels, a voice room and four people online.</figcaption>
        </figure>
      </section>

      <section class="l-strip" aria-label="Cove at a glance">
        <ul>
          <li><b>8 seats</b><span>per voice room, peer to peer</span></li>
          <li><b>__REGION_COUNT__ today</b><span>more as more people join</span></li>
          <li><b>10 MB · 8 MB</b><span>free pictures, files and clips</span></li>
          <li><b>MIT</b><span>all of the code, free to run</span></li>
        </ul>
      </section>

__COMMUNITY__

      <section class="l-sec" id="servers" aria-labelledby="servers-title">
        <p class="l-label">Servers</p>
        <h2 class="l-h2" id="servers-title">__REGION_COUNT__. One room.</h2>
        <p class="l-sub">
          Cove runs in __WHERE__. The closest one answers you, so a message does not cross
          the world twice. Everyone still shares the same servers, channels and voice rooms.
        </p>
        <div class="l-places" data-count="__REGION_COUNT_N__">
          __PLACES__
        </div>
        <p class="l-place-foot">
          Every place runs the same small machine. <a href="/status">See them live</a>.
        </p>
        <p class="l-grow">
          <strong>More servers are coming.</strong> More servers will be added as more people
          join and interest in Cove grows. <a href="/app?mode=register">Join early</a> and help
          us grow.
        </p>
      </section>

      <section class="l-sec" id="why" aria-labelledby="why-title">
        <p class="l-label">Why Cove</p>
        <h2 class="l-h2" id="why-title">Small on purpose.</h2>
        <p class="l-sub">
          A big client carries features most people never open. Cove keeps the parts a
          group actually uses, and makes them quick on a phone and a cheap server.
        </p>

        <div class="l-ledger">
          <div class="l-row">
            <p class="l-label">Voice</p>
            <h3>Click a room and you are in.</h3>
            <div>
              <p>
                Audio goes straight between browsers. There is no bot to invite, no
                waiting room and no per-minute bill. Share a screen in a channel, or
                call one friend from a direct message.
              </p>
              <ul>
                <li>Eight people per room, with a speaking ring on each name</li>
                <li>Screen share with a window for every shared screen</li>
                <li>When a network blocks the direct path, a TURN relay steps in</li>
              </ul>
            </div>
          </div>

          <div class="l-row">
            <p class="l-label">Control</p>
            <h3>Small enough to know everyone.</h3>
            <div>
              <p>
                Give a role the rights it needs and nothing more. Set a channel so one
                role can read it and another cannot. Slow mode keeps a busy channel
                readable, and a report reaches the owner in a private inbox.
              </p>
              <ul>
                <li>Roles, per-channel permissions and folders</li>
                <li>Replies, threads and message search</li>
                <li>An old-message limit per server</li>
                <li>Reports reach the owner, in a private inbox</li>
              </ul>
            </div>
          </div>

          <div class="l-row">
            <p class="l-label">Speed</p>
            <h3>Light on the phone, light on the server.</h3>
            <div>
              <p>
                There is no heavy desktop client and no tracker that follows you to
                other sites. The app keeps its shell on your disk, so the second visit
                opens before a big site would have finished loading its scripts.
              </p>
              <ul>
                <li>One Node process and one Postgres database</li>
                <li>Pictures and clips live in your own storage</li>
                <li>Works in a phone browser without an app store</li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section class="l-sec" id="features" aria-labelledby="features-title">
        <p class="l-label">In the box</p>
        <h2 class="l-h2" id="features-title">Everything a small group needs, and little else.</h2>
        <p class="l-sub">No add-ons, no locked row in a settings page. This is the whole list.</p>
        <div class="l-grid">
          <div class="l-card"><span class="l-tick"></span><span><b>Text channels</b><span>Topics, categories and folders</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Voice rooms</b><span>One click, eight seats, screen share</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Direct messages</b><span>Friends, calls and quiet one-to-one chats</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Roles and rights</b><span>Per-channel access for each role</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Threads</b><span>Move a side talk out of the main room</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Search</b><span>Find an old message by word or by person</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Pinned messages</b><span>Keep the rules and links one click away</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Pictures, GIFs, clips, files</b><span>Pictures and clips; files up to 10 MB on Free</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Notifications</b><span>Desktop push, even with the app closed</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Two-factor sign-in</b><span>Any authenticator app, plus recovery codes</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Invites</b><span>A code for the door, and you can revoke it</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Moderation</b><span>Slow mode, reports and account blocking</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Windows app</b><span>The same Cove in its own window, self-updating</span></span></div>
          <div class="l-card"><span class="l-tick"></span><span><b>Rust Preview</b><span>The default lighter Windows app</span></span></div>
        </div>
      </section>

      <section class="l-sec l-rust" id="rust" aria-labelledby="rust-title">
        <div class="l-rust-box">
          <div>
            <p class="l-label">Default · Rust Preview</p>
            <h2 class="l-h2" id="rust-title">A lighter Cove, built in Rust.</h2>
            <p class="l-sub">
              <strong>Cove Rust Preview</strong> is now the default Windows app. It is built with
              Rust and Tauri, uses the same account, servers, chats and calls as Cove, installs
              beside the standard app, and updates itself from its own preview channel.
            </p>
            <div class="l-cta">
              <a class="l-btn l-btn-primary" href="/download/rust">Download Rust Preview</a>
              <a class="l-btn l-btn-ghost" href="/download">Windows install notes</a>
            </div>
            <p class="l-note">
              Preview build. Like the standard app, it is not yet signed with a paid
              certificate, so Windows shows one SmartScreen warning on the first install.
            </p>
          </div>
          <ul class="l-rust-facts">
            <li><b>About 4 MB today</b><span>The older Electron installer is about __MB__ MB. Rust Preview uses the Windows web runtime.</span></li>
            <li><b>Same account</b><span>Your servers, chats, calls and screen share carry over.</span></li>
            <li><b>Side by side</b><span>Installs as a separate app, so it sits beside the standard app and never replaces it.</span></li>
          </ul>
        </div>
      </section>

      <section class="l-sec" id="compare" aria-labelledby="compare-title">
        <p class="l-label">Compare</p>
        <h2 class="l-h2" id="compare-title">Cove next to the big rooms.</h2>
        <p class="l-sub">
          Different tools for different groups. This table compares the things people
          ask about before they move.
        </p>
        <p class="l-swipe">Swipe the table sideways to see every column.</p>
        <div class="l-table-wrap">
          <table class="l-table">
            <thead>
              <tr>
                <th scope="col">What matters</th>
                <th scope="col" class="is-cove">Cove</th>
                <th scope="col">Discord</th>
                <th scope="col">Fluxer</th>
                <th scope="col">Stoat</th>
              </tr>
            </thead>
            <tbody>
              <tr><th scope="row">Free core features</th><td class="is-cove">Yes</td><td>Yes</td><td>Yes</td><td>Yes</td></tr>
              <tr><th scope="row">Open source</th><td class="is-cove">MIT</td><td>No</td><td>AGPL</td><td>Yes</td></tr>
              <tr><th scope="row">Self-host on one small server</th><td class="is-cove">Yes</td><td>No</td><td>About 25 services</td><td>About 15 services</td></tr>
              <tr><th scope="row">No phone number or ID</th><td class="is-cove">Yes</td><td>Sometimes asks</td><td>Yes</td><td>Yes</td></tr>
              <tr><th scope="row">Voice without a media server bill</th><td class="is-cove">Peer to peer</td><td>Their servers</td><td>LiveKit</td><td>LiveKit</td></tr>
              <tr><th scope="row">Works in a phone browser</th><td class="is-cove">Yes</td><td>Yes</td><td>Yes</td><td>Yes</td></tr>
              <tr><th scope="row">Windows app that updates itself</th><td class="is-cove">Yes</td><td>Yes</td><td>Yes</td><td>Yes</td></tr>
              <tr><th scope="row">Per-channel role permissions</th><td class="is-cove">Yes</td><td>Yes</td><td>Yes</td><td>Yes</td></tr>
            </tbody>
          </table>
        </div>
        <p class="l-fine">
          Checked by hand in December 2026. Tell us if a line is wrong. Read the
          <a href="/discord-alternative">full comparison and switching guide</a>.
        </p>
      </section>

      <section class="l-sec" aria-labelledby="free-title">
        <div class="l-free">
          <div>
            <p class="l-label">The deal</p>
            <h2 id="free-title">Free, with room to grow.</h2>
            <p>
              Cove is free to use. Plus and Pro add more servers and a profile badge if
              you want them; there is no Nitro and no message limit you can buy your way
              out of. Voice is peer to peer, so a long call does not add to the bill,
              and pictures live in storage we already pay for.
            </p>
          </div>
          <ul>
            <li>The core features on this page, for everyone</li>
            <li>No ads, no ad tracker, no data sold</li>
            <li>Read the code, change it, run your own copy</li>
            <li>The free plan's limits are technical, not a trick</li>
          </ul>
        </div>
        <p class="l-fine">
          The real limits: eight people per voice room, pictures and files up to 10 MB,
          clips up to 8 MB, and rate limits that stop floods and scrapers. Details on the
          <a href="/faq">questions page</a>.
        </p>
      </section>

      <section class="l-sec" id="download" aria-labelledby="download-title">
        <div class="l-dl">
          <div>
            <p class="l-label">Windows</p>
            <h2 id="download-title">The same Cove, in its own window.</h2>
            <p>
              Windows 10 or 11, 64-bit. <strong>Cove Rust Preview</strong> is the default download,
              about 4 MB and built with Rust and Tauri. Install it once and it updates itself.
              Calls and direct messages reach you even when the window is closed. The browser
              works just as well if you would rather not install.
            </p>
            <p>
              Prefer the older build? <a href="/download/standard"><strong>The standard Electron
              app</strong></a> is about __MB__ MB and updates itself on its own release feed. It
              installs beside Rust Preview.
            </p>
          </div>
          <div class="l-dl-actions">
            <a class="l-btn l-btn-primary" href="/download/windows">Download for Windows</a>
            <a class="l-btn l-btn-ghost" href="/download/standard">Standard app</a>
            <a class="l-btn l-btn-ghost" href="/download">Install notes</a>
            <p class="l-note">Not signed with a paid certificate yet, so Windows shows one SmartScreen warning on the first install.</p>
          </div>
        </div>
      </section>

      <section class="l-sec" id="questions" aria-labelledby="questions-title">
        <p class="l-label">Questions</p>
        <h2 class="l-h2" id="questions-title">The things people ask first.</h2>
        <div class="l-faq">
__HOME_FAQ__
        </div>
      </section>

      <section class="l-end" aria-labelledby="end-title">
        <div class="l-end-in">
          <div>
            <h2 id="end-title">Start with one small server.</h2>
            <p>Make an account, name your server, send the invite. It takes a minute.</p>
          </div>
          <div class="l-cta">
            <a class="l-btn l-btn-primary" href="/app?mode=register">Create your free account</a>
            <a class="l-btn l-btn-ghost" href="/app">Sign in</a>
          </div>
        </div>
      </section>`;

function structuredData(build) {
  return JSON.stringify(
    {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'WebSite',
          name: 'Cove',
          url: `${PUBLIC_ORIGIN}/`,
          description:
            'A free, open source chat and voice app for small groups, with servers, channels, roles, peer-to-peer voice and a lighter Rust Windows app.',
          inLanguage: 'en',
        },
        {
          '@type': 'Organization',
          name: 'Cove',
          url: `${PUBLIC_ORIGIN}/`,
          logo: {
            '@type': 'ImageObject',
            url: `${PUBLIC_ORIGIN}/icon-512.png`,
            width: 512,
            height: 512,
          },
          sameAs: ['https://github.com/btwfrost/cove'],
          contactPoint: {
            '@type': 'ContactPoint',
            contactType: 'customer support',
            email: SUPPORT_EMAIL,
            url: `${PUBLIC_ORIGIN}/contact`,
          },
        },
        {
          '@type': 'SoftwareApplication',
          name: 'Cove',
          url: `${PUBLIC_ORIGIN}/`,
          description:
            'Open source chat and voice app with servers, roles, channels, direct messages, screen share and peer-to-peer voice.',
          applicationCategory: 'CommunicationApplication',
          operatingSystem: 'Web, Windows 10, Windows 11',
          softwareVersion: build.version,
          screenshot: `${PUBLIC_ORIGIN}/landing-app.webp?v=3`,
          downloadUrl: `${PUBLIC_ORIGIN}/download/standard`,
          fileSize: `${build.mb}MB`,
          license: 'https://github.com/btwfrost/cove/blob/main/LICENSE',
          codeRepository: 'https://github.com/btwfrost/cove',
          sameAs: ['https://github.com/btwfrost/cove'],
          featureList: [
            'Servers, text channels and folders',
            'Roles and per-channel permissions',
            'Threads, replies, message search and pinned messages',
            'Direct messages and calls',
            'Peer-to-peer voice rooms for up to eight people',
            'Screen share',
            'Pictures, GIFs, files and short clips',
            'A standard Windows app that updates itself',
            'Cove Rust Preview, the default lighter Windows app, updates itself',
            'Two-factor sign-in and account recovery codes',
          ],
          offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        },
        {
          '@type': 'SoftwareApplication',
          name: 'Cove Rust Preview',
          url: `${PUBLIC_ORIGIN}/download/rust`,
          description:
            'The default lightweight Windows app for Cove, built with Rust and Tauri, with the same account, servers, chats and calls.',
          applicationCategory: 'CommunicationApplication',
          operatingSystem: 'Windows 10, Windows 11',
          softwareVersion: RUST_PREVIEW.version,
          downloadUrl: `${PUBLIC_ORIGIN}/download/windows`,
          license: 'https://github.com/btwfrost/cove/blob/main/LICENSE',
          codeRepository: 'https://github.com/btwfrost/cove',
          offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        },
        {
          '@type': 'FAQPage',
          mainEntity: HOME_FAQ_ITEMS.map((item) => ({
            '@type': 'Question',
            name: item.q,
            acceptedAnswer: {
              '@type': 'Answer',
              text: item.a.map(plainText).join(' '),
            },
          })),
        },
      ],
    },
    null,
    2,
  ).replace(/</g, '\\u003c');
}

/**
 * The official servers, drawn as cards on the home page. Empty when the
 * operator has not pinned any, so the page keeps its shape.
 */
function communitySection(servers) {
  if (!Array.isArray(servers) || servers.length === 0) return '';
  const cards = servers
    .map((row) => {
      const name = escapeHtml(String(row.name ?? 'Cove server').slice(0, 60));
      const id = encodeURIComponent(String(row.id ?? ''));
      const blurb = String(row.directory_blurb ?? '').trim();
      const line = escapeHtml((blurb || 'A public Cove server.').slice(0, 120));
      const count = Number(row.member_count) || 0;
      return `          <li>
            <a class="l-community-card" href="/servers/${id}">
              <b>${name}<span class="l-check" role="img" aria-label="Official Cove server" title="Official Cove server">✓</span></b>
              <span>${line}</span>
              <em>${count} ${count === 1 ? 'member' : 'members'} · Official</em>
            </a>
          </li>`;
    })
    .join('\n');
  return `      <section class="l-sec l-community" id="community" aria-labelledby="community-title">
        <p class="l-label">Community</p>
        <h2 class="l-h2" id="community-title">Official servers</h2>
        <p class="l-sub">
          Servers the Cove team runs. Open one, look around, and say hello.
        </p>
        <ul class="l-community-list">
${cards}
        </ul>
        <p class="l-place-foot"><a href="/servers">See all public servers</a>.</p>
      </section>`;
}

/** The page a visitor sees at `/` before they sign in. */
export function landingPage(servers = []) {
  const build = installer();
  const regions = regionList();
  const placeCount = `${regions.length} ${regions.length === 1 ? 'place' : 'places'}`;
  return page({
    path: '/',
    title: 'Cove — free Discord alternative for chat and voice',
    description:
      'Cove is a free Discord alternative for small groups: chat, voice and screen sharing in your browser. No ads, no Nitro, and a lighter Rust Windows app.',
    body: BODY.replace(/__COMMUNITY__/g, communitySection(servers))
      .replace(/__HOME_FAQ__/g, homeFaqHtml())
      .replace(/__MB__/g, String(build.mb))
      .replace(/__REGION_COUNT_N__/g, String(regions.length))
      .replace(/__REGION_COUNT__/g, placeCount)
      .replace(/__WHERE__/g, escapeHtml(regionSentence()))
      .replace(
        /__PLACES__/g,
        regions
          .map(
            (region) =>
              `<div class="l-place"><b>${escapeHtml(region.name)}</b><span>${escapeHtml(regionBlurb(region.code))}</span><em>${escapeHtml(region.code)}</em></div>`,
          )
          .join(''),
      ),
    jsonLd: structuredData(build),
    preload: '/landing-app.webp?v=3',
    css: CSS,
    chrome: 'landing',
  });
}
