// Server-rendered public pages: plans, support, donate, contact, status and
// the legal pages. Each one is complete HTML without the app bundle, so a
// search engine and a slow phone read the whole page in one request. The few
// controls that need the API use the small shared script in public/public-pages.js.

import { page } from './pages.mjs';
import { PLANS, DONATION_AMOUNTS } from './billing.mjs';
import { LEGAL_DOCS } from '../shared/legal.js';
import { OPERATOR_NAME, SUPPORT_EMAIL } from './instance.mjs';

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  );
}

function price(cents) {
  return cents === 0 ? 'Free' : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

const DESCRIPTIONS = {
  '/plans':
    'Compare Cove plans: Free, Plus and Pro. Every plan includes chat, voice and screen share; paid plans add more servers, larger uploads and longer search.',
  '/support':
    'Get help with Cove: setup, invites, voice, billing, account and safety. Read the FAQ or send a private message to the operator.',
  '/donate':
    'Give once to help keep Cove online. A one-time card payment through Stripe; no account and no subscription needed.',
  '/contact':
    'Send a data request, a rules question or a security report to the person who runs Cove. Only the operator can read it.',
  '/status':
    'Live health of Cove: the app, the database, open connections and voice rooms, refreshed every 30 seconds.',
  '/rules':
    'The short rules for Cove: no harassment, no spam, no illegal content, no scraping. How to report a message or a person to the operator.',
  '/terms':
    'What you agree to when you use Cove: your account, your content, fair use, the MIT licence for the code, and how the service can change.',
  '/privacy':
    'What Cove stores, where it sits, how long it stays, the cookie-free Umami analytics, and how to ask for a copy or for deletion: messages, pictures, sign-in and technical logs.',
};

const PUBLIC_PAGE_CSS = `
  header.p-top {
    display: block; width: 100%; padding: 0; margin: 0;
    border-bottom: 1px solid rgba(255,255,255,0.06);
  }
  .p-top-in {
    width: min(64rem, 100% - 2.5rem); margin: 0 auto;
    min-height: 64px; display: flex; flex-wrap: wrap; align-items: center;
    justify-content: space-between; gap: 0.5rem 1rem; padding: 0.6rem 0;
  }
  .p-back { color: #9fb0c6; font-size: 0.9rem; }
  .p-nav { display: flex; flex-wrap: wrap; align-items: center; gap: 0.2rem; font-size: 0.9rem; }
  .p-nav a { color: #9fb0c6; padding: 0.45rem 0.65rem; border-radius: 8px; }
  .p-nav a:hover { color: #f8fafc; background: rgba(255,255,255,0.05); }
  .p-nav a.p-logo { display: inline-flex; align-items: center; padding: 0.3rem 0.45rem; }
  .p-logo img { display: block; }
  .p-hero { max-width: 44rem; margin: 0 auto 1.8rem; text-align: center; }
  .p-kicker {
    margin: 0; font-size: 0.7rem; font-weight: 650; letter-spacing: 0.18em;
    text-transform: uppercase; color: #8ea0ff;
  }
  .p-hero h1 { margin: 0.7rem 0 0; }
  .p-lede { margin: 0.8rem auto 0; max-width: 40rem; }
  .p-grid { display: grid; gap: 0.85rem; }
  .p-grid-3 { grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); }
  .p-plans { grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); margin-top: 1.5rem; }
  .p-card {
    display: flex; flex-direction: column; border: 1px solid #3f4147; border-radius: 10px;
    padding: 1.25rem; background: #2b2d31; min-width: 0;
  }
  .p-card-hot { border-color: rgba(88,101,242,0.6); background: rgba(88,101,242,0.1); }
  .p-card h2 { margin: 0; font-size: 1.25rem; color: #f8fafc; }
  .p-card p { margin: 0.35rem 0 0; }
  .p-badge {
    align-self: flex-start; margin-bottom: 0.55rem; border-radius: 4px; padding: 0.15rem 0.5rem;
    background: #5865f2; color: #fff; font-size: 0.65rem; font-weight: 700;
    letter-spacing: 0.06em; text-transform: uppercase;
  }
  .p-muted { color: #9fb0c6; font-size: 0.9rem; }
  .p-price { margin-top: 0.8rem !important; }
  .p-price strong { color: #fff; font-size: 1.8rem; line-height: 1.1; }
  .p-price span { color: #949ba4; font-size: 0.85rem; }
  .p-list { list-style: none; padding: 0; margin: 0.9rem 0 1.1rem; flex: 1; }
  .p-list li { color: #c7ccd3; font-size: 0.88rem; padding: 0.22rem 0 0.22rem 1.35rem; position: relative; }
  .p-list li::before { content: '✓'; position: absolute; left: 0; color: #8ea0ff; font-weight: 700; }
  .p-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 0.4rem;
    min-height: 42px; padding: 0.65rem 1rem; border-radius: 6px; border: 1px solid #4e505c;
    background: transparent; color: #f2f3f5; font: inherit; font-size: 0.9rem;
    font-weight: 650; cursor: pointer; text-align: center;
  }
  .p-btn:hover { background: rgba(255,255,255,0.06); }
  .p-btn-main { background: #5865f2; border-color: #5865f2; color: #fff; }
  .p-btn-main:hover { background: #4752c4; }
  .p-btn[disabled] { opacity: 0.55; cursor: not-allowed; }
  .p-cta-card {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 0.85rem; margin-top: 1rem; padding: 1rem 1.15rem; border: 1px solid #3f4147;
    border-radius: 10px; background: #2b2d31;
  }
  .p-cta-card p { margin: 0; }
  .p-small-center { margin: 1.1rem 0 0; text-align: center; font-size: 0.8rem; color: #949ba4; }
  .p-link-card {
    display: flex; flex-direction: column; gap: 0.35rem; border: 1px solid #3f4147;
    border-radius: 10px; padding: 1rem; background: #2b2d31; min-width: 0;
  }
  .p-link-card:hover { border-color: rgba(88,101,242,0.6); background: #313338; }
  .p-card-title { color: #f8fafc; font-size: 0.95rem; font-weight: 650; }
  .p-card-body { color: #9fb0c6; font-size: 0.82rem; line-height: 1.5; }
  .p-card-open { color: #949ba4; font-size: 0.75rem; margin-top: 0.2rem; }
  .p-panel {
    border: 1px solid #3f4147; border-radius: 10px; padding: 1.25rem;
    background: #2b2d31; max-width: 42rem; margin: 1.5rem auto 0;
  }
  .p-panel h2 { margin: 0; font-size: 1.2rem; }
  .p-notice {
    margin: 1rem auto 0; max-width: 40rem; border: 1px solid rgba(88,101,242,0.5);
    border-radius: 8px; padding: 0.8rem 1rem; background: rgba(88,101,242,0.12);
    color: #dfe3ff; font-size: 0.9rem; text-align: center;
  }
  .p-notice-error { border-color: rgba(242,63,67,0.5); background: rgba(242,63,67,0.12); color: #ffb9bb; }
  .p-gifts { display: grid; grid-template-columns: repeat(auto-fit, minmax(6rem, 1fr)); gap: 0.5rem; }
  .p-gift {
    min-height: 48px; border-radius: 8px; border: 1px solid #4e505c; background: #1e1f22;
    color: #f2f3f5; font: inherit; font-size: 1rem; font-weight: 650; cursor: pointer;
  }
  .p-gift:hover { border-color: #5865f2; background: #313338; }
  .p-gift[disabled] { opacity: 0.55; cursor: wait; }
  .p-form { max-width: 42rem; margin: 1.5rem auto 0; }
  .p-fieldset { border: 0; padding: 0; margin: 0 0 1rem; min-width: 0; }
  .p-fieldset legend { padding: 0; margin-bottom: 0.45rem; color: #9fb0c6; font-size: 0.82rem; }
  .p-topics { display: grid; gap: 0.4rem; }
  .p-topic {
    width: 100%; text-align: left; border: 1px solid #3f4147; border-radius: 8px;
    padding: 0.65rem 0.75rem; background: transparent; color: #c7ccd3; font: inherit;
    font-size: 0.88rem; cursor: pointer;
  }
  .p-topic:hover { border-color: #4e505c; }
  .p-topic[aria-pressed="true"] { border-color: rgba(88,101,242,0.7); background: rgba(88,101,242,0.12); color: #e7eaff; }
  .p-label { display: flex; justify-content: space-between; gap: 1rem; margin-bottom: 0.4rem; color: #9fb0c6; font-size: 0.82rem; }
  .p-input {
    width: 100%; border-radius: 8px; border: 1px solid #3f4147; background: #1e1f22;
    color: #dbdee1; padding: 0.75rem; font: inherit; font-size: 0.95rem; line-height: 1.5;
  }
  .p-input:focus { outline: 2px solid #5865f2; outline-offset: 1px; }
  .p-note {
    margin-top: 0.75rem; border: 1px solid #3f4147; border-radius: 8px; padding: 0.75rem;
    background: rgba(30,31,34,0.6); color: #949ba4; font-size: 0.75rem; line-height: 1.55;
  }
  .p-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem; margin-top: 1rem; }
  .p-actions-links { display: flex; flex-wrap: wrap; gap: 0.75rem; font-size: 0.78rem; }
  .p-status-card {
    display: flex; align-items: center; gap: 1rem; margin-top: 1.4rem; padding: 1.1rem;
    border-radius: 10px; border: 1px solid #2b2d31; background: #1e1f22;
  }
  .p-status-card.p-up { border-color: rgba(35,165,90,0.4); background: rgba(35,165,90,0.1); }
  .p-status-card.p-down { border-color: rgba(242,63,67,0.4); background: rgba(242,63,67,0.1); }
  .p-status-card.p-partial { border-color: rgba(240,178,50,0.4); background: rgba(240,178,50,0.1); }
  .p-status-icon {
    display: inline-flex; align-items: center; justify-content: center; width: 42px; height: 42px;
    flex: 0 0 auto; border-radius: 50%; background: #4e5058; color: #dbdee1; font-weight: 700;
  }
  .p-status-card.p-up .p-status-icon { background: #23a55a; color: #fff; }
  .p-status-card.p-down .p-status-icon { background: #f23f43; color: #fff; }
  .p-status-card.p-partial .p-status-icon { background: #f0b232; color: #111214; }
  .p-status-title { margin: 0; color: #f2f3f5; font-size: 1rem; font-weight: 700; }
  .p-status-detail { margin: 0.15rem 0 0; color: #b5bac1; font-size: 0.78rem; }
  .p-panel-dark { border: 1px solid #2b2d31; border-radius: 10px; padding: 1rem; background: #1e1f22; margin-top: 1rem; }
  .p-panel-dark h2 { font-size: 0.92rem; margin: 0; }
  .p-panel-dark p { margin: 0.35rem 0 0; font-size: 0.78rem; color: #b5bac1; }
  .p-regions { list-style: none; padding: 0; margin: 1rem 0 0; display: grid; gap: 0.5rem; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); }
  .p-region { border: 1px solid #2b2d31; border-radius: 8px; padding: 0.65rem 0.75rem; background: #111214; min-width: 0; }
  .p-region-top { display: flex; align-items: center; gap: 0.5rem; }
  .p-region-name { color: #f2f3f5; font-size: 0.88rem; font-weight: 600; }
  .p-region-state { margin-left: auto; font-size: 0.65rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; }
  .p-region-meta { margin: 0.25rem 0 0 0.95rem; color: #949ba4; font-size: 0.72rem; }
  .p-dot { width: 8px; height: 8px; border-radius: 50%; background: #80848e; flex: 0 0 auto; }
  .p-dot-up { background: #23a55a; }
  .p-dot-down { background: #f23f43; }
  .p-services { display: grid; gap: 0.5rem; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); margin-top: 0.65rem; }
  .p-service {
    display: flex; align-items: center; gap: 0.75rem; border: 1px solid #2b2d31;
    border-radius: 8px; padding: 0.65rem 0.75rem; background: #1e1f22; min-width: 0;
  }
  .p-service-name { flex: 1; color: #dbdee1; font-size: 0.85rem; min-width: 0; }
  .p-service-value { color: #f2f3f5; font-size: 0.85rem; font-weight: 650; }
  .p-service-value.good { color: #57f287; }
  .p-service-value.bad { color: #fa777c; }
  .p-legal { max-width: 48rem; margin: 0 auto; }
  .p-legal h2 { margin: 1.7rem 0 0.5rem; font-size: 1.1rem; }
  .p-legal ul { list-style: none; padding: 0; margin: 0; }
  .p-legal li { position: relative; padding: 0 0 0.55rem 1rem; color: #b5bac1; font-size: 0.93rem; }
  .p-legal li::before { content: ''; position: absolute; left: 0; top: 0.62rem; width: 4px; height: 4px; border-radius: 50%; background: #5865f2; }
  .p-legal-nav { max-width: 48rem; margin: 2.2rem auto 0; padding-top: 1.1rem; border-top: 1px solid #3f4147; display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; font-size: 0.78rem; color: #949ba4; }
  .p-legal-nav a { color: #949ba4; }
  .p-legal-nav a:hover { color: #f2f3f5; }
  @media (max-width: 520px) {
    .p-top-in { width: min(64rem, 100% - 1.5rem); }
    .p-panel { padding: 1rem; }
    .p-actions .p-btn { width: 100%; }
  }
`;

function publicPage({ title, description, path, canonical, body, scripts = '' }) {
  return page({
    title,
    description,
    path,
    canonical: canonical ?? path,
    body: `${body}${scripts ? `\n${scripts}` : ''}`,
    chrome: 'public',
    css: PUBLIC_PAGE_CSS,
  });
}

function planCards(signedIn) {
  return Object.values(PLANS)
    .map((plan) => {
      const paid = plan.priceCents > 0;
      const free = plan.id === 'free';
      const href = free
        ? signedIn
          ? '/app'
          : '/app?mode=register'
        : signedIn
          ? '/settings/account'
          : '/app?mode=register';
      const action = free
        ? signedIn
          ? 'Open Cove'
          : 'Start free'
        : signedIn
          ? 'Manage in Account'
          : 'Make an account to upgrade';
      return `<article class="p-card${plan.id === 'plus' ? ' p-card-hot' : ''}">
        ${plan.id === 'plus' ? '<span class="p-badge">Most popular</span>' : ''}
        <h2>${escapeHtml(plan.name)}</h2>
        <p class="p-muted">${escapeHtml(plan.blurb)}</p>
        <p class="p-price"><strong>${price(plan.priceCents)}</strong>${paid ? '<span> / month</span>' : ''}</p>
        <ul class="p-list">${plan.features.map((feature) => `<li>${escapeHtml(feature)}</li>`).join('')}</ul>
        <a class="p-btn${plan.id === 'plus' ? ' p-btn-main' : ''}" href="${href}">${action}</a>
      </article>`;
    })
    .join('');
}

export function plansPage({ signedIn = false } = {}) {
  const body = `
      <section class="p-hero">
        <p class="p-kicker">Plans</p>
        <h1>More room, when your group grows.</h1>
        <p class="p-lede">Every plan includes chat, voice and screen share. Paid plans add servers, larger uploads, longer search and a profile badge.</p>
      </section>
      <section class="p-grid p-plans" aria-label="Plans">${planCards(signedIn)}</section>
      <section class="p-cta-card">
        <div>
          <p class="p-card-title">${signedIn ? 'Your plan belongs to your account.' : 'Plans belong to an account.'}</p>
          <p class="p-muted">${
            signedIn
              ? 'See your current plan and every limit in Account settings.'
              : 'Make a free account first. You can upgrade or cancel at any time.'
          }</p>
        </div>
        <a href="${signedIn ? '/settings/account' : '/app?mode=register'}" class="p-btn p-btn-main">${
          signedIn ? 'Manage your plan →' : 'Create a free account →'
        }</a>
      </section>
      <p class="p-small-center">Questions about a plan? <a href="/support">Visit Support</a>.</p>`;
  return publicPage({
    title: 'Cove plans',
    description: DESCRIPTIONS['/plans'],
    path: '/plans',
    body,
  });
}

const HELP_LINKS = [
  ['/faq', 'Questions and answers', 'Accounts, voice, privacy, uploads and the Windows app.'],
  ['/plans', 'Plans and limits', 'What each plan adds, and where to change it.'],
  ['/import', 'Move from Discord', 'Read the six import steps and what comes over.'],
  ['/download', 'Windows app', 'Download Cove or let the app update itself.'],
  ['/faq', 'Voice and screen share', 'Microphone, speakers, and screen sharing help.'],
  ['/contact', 'Contact the operator', 'Report a problem or ask a private question.'],
];

export function supportPage() {
  const body = `
      <section class="p-hero">
        <p class="p-kicker">Support</p>
        <h1>How can we help?</h1>
        <p class="p-lede">Pick a topic. If the answer is not here, send a private message to the operator.</p>
      </section>
      <section class="p-grid p-grid-3" aria-label="Help topics">
        ${HELP_LINKS.map(
          ([href, title, copy]) => `<a class="p-link-card" href="${href}">
            <span class="p-card-title">${escapeHtml(title)}</span>
            <span class="p-card-body">${escapeHtml(copy)}</span>
            <span class="p-card-open">Open →</span>
          </a>`,
        ).join('')}
      </section>
      <section class="p-cta-card">
        <a href="/contact" class="p-btn p-btn-main">Send a private message</a>
        <a href="/status" class="p-btn">Check the service status →</a>
      </section>
      <p class="p-small-center">Want to help pay for the machines? <a href="/donate">Make a one-time gift</a>.</p>`;
  return publicPage({
    title: 'Support — Cove',
    description: DESCRIPTIONS['/support'],
    path: '/support',
    body,
    scripts: '<script src="/public-pages.js" defer></script>',
  });
}

export function donatePage({ donated = false, cancelled = false } = {}) {
  const notice = donated
    ? 'Thank you. Your gift helps keep Cove online.'
    : cancelled
      ? 'The donation was cancelled. Nothing was charged.'
      : '';
  const body = `
      <section class="p-hero">
        <p class="p-kicker">Donate</p>
        <h1>Give once. Keep Cove small.</h1>
        <p class="p-lede">Cove is free to use. A one-time gift helps pay for the machines, the domain and the work behind it. There is no subscription.</p>
      </section>
      <p id="donate-notice" class="p-notice" role="status"${notice ? '' : ' hidden'}>${escapeHtml(notice)}</p>
      <section class="p-panel" aria-labelledby="donate-amount-title">
        <h2 id="donate-amount-title">Pick an amount</h2>
        <p class="p-muted">Stripe handles the card. Cove never sees your card number, and nothing is charged again later.</p>
        <div class="p-gifts">
          ${DONATION_AMOUNTS.map(
            (cents) => `<button type="button" class="p-gift" data-amount="${cents}">$${cents / 100}</button>`,
          ).join('')}
        </div>
      </section>
      <section class="p-grid p-grid-3" style="margin-top: 1rem">
        <a class="p-link-card" href="/faq"><span class="p-card-title">Questions about Cove</span><span class="p-card-open">Open →</span></a>
        <a class="p-link-card" href="/contact"><span class="p-card-title">Ask the operator</span><span class="p-card-open">Open →</span></a>
        <a class="p-link-card" href="/plans"><span class="p-card-title">See paid plans</span><span class="p-card-open">Open →</span></a>
        <a class="p-link-card" href="/support"><span class="p-card-title">Get help</span><span class="p-card-open">Open →</span></a>
      </section>`;
  return publicPage({
    title: 'Donate to Cove',
    description: DESCRIPTIONS['/donate'],
    path: '/donate',
    body,
    scripts: '<script src="/public-pages.js" defer></script>',
  });
}

const CONTACT_TOPICS = [
  ['privacy', 'Privacy: a copy of my data, a correction, or deletion'],
  ['rules', 'Rules: report something, or ask about a decision'],
  ['terms', 'Terms: a question about the terms of service'],
  ['security', 'Security: a bug or a break-in'],
  ['other', 'Something else'],
];

export function contactPage() {
  const body = `
      <section class="p-hero" style="text-align:left; margin-left:0">
        <h1>Contact the operator</h1>
        <p class="p-lede" style="margin-left:0">This instance is run by ${escapeHtml(OPERATOR_NAME)}, the data controller. This is a private message that only the operator can read. No other user can see it, and it is never shown on your profile. You can also write to <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}">${escapeHtml(SUPPORT_EMAIL)}</a>.</p>
      </section>
      <form id="contact-form" class="p-form" novalidate>
        <fieldset class="p-fieldset">
          <legend>Topic</legend>
          <div class="p-topics">
            ${CONTACT_TOPICS.map(
              ([value, label], index) =>
                `<button type="button" class="p-topic" data-topic="${value}" aria-pressed="${index === 0 ? 'true' : 'false'}">${escapeHtml(label)}</button>`,
            ).join('')}
          </div>
        </fieldset>
        <label class="p-label" for="contact-message">Your message <span id="contact-count">0 / 4000</span></label>
        <textarea class="p-input" id="contact-message" name="message" rows="6" maxlength="4000" required placeholder="Say what happened, with dates and usernames if they matter."></textarea>
        <div class="p-note">You must be signed in to send this, so the operator can answer you and so the form cannot be flooded. Messages are limited to three a day. This is not a public support desk: use the Report button for a person or a message, so the evidence is saved too.</div>
        <div class="p-actions">
          <div class="p-actions-links">
            <a href="/rules">Rules</a>
            <a href="/terms">Terms</a>
            <a href="/privacy">Privacy</a>
          </div>
          <button type="submit" id="contact-send" class="p-btn p-btn-main" disabled>Send privately</button>
        </div>
        <p id="contact-status" class="p-notice" role="status" hidden></p>
      </form>`;
  return publicPage({
    title: 'Contact the operator — Cove',
    description: DESCRIPTIONS['/contact'],
    path: '/contact',
    body,
    scripts: '<script src="/public-pages.js" defer></script>',
  });
}

function emailInfo(state) {
  switch (state) {
    case 'inactive':
      return {
        value: 'Sender inactive',
        good: false,
        title: 'Email codes are not being sent',
        body: 'The Mailjet sender is inactive. A new account cannot verify its email until the sender is active.',
      };
    case 'failed':
      return {
        value: 'Last send failed',
        good: false,
        title: 'Email codes may not be sent',
        body: 'The last attempt to send an email failed. A new account may not get its code.',
      };
    case 'error':
      return {
        value: 'Check failed',
        good: false,
        title: 'Cannot check sign-in email',
        body: 'Cove could not confirm that sign-in email works. This can be a short network problem; if it stays red, contact the operator.',
      };
    case 'ok':
      return { value: 'Working', good: true, title: '', body: '' };
    case 'off':
      return { value: 'Not set up', good: true, title: '', body: '' };
    default:
      return { value: 'Checking…', good: true, title: '', body: '' };
  }
}

function statusSummary(status) {
  const email = emailInfo(status?.email?.state);
  const regionsDown = status ? status.servers.filter((server) => server.state === 'down').length : 0;
  const regionsMissing = status ? Math.max(0, status.totalServers - status.checkedServers) : 0;
  const regionsBad = regionsDown > 0 || regionsMissing > 0;
  const state = !status
    ? 'loading'
    : !status.ok || status.database === 'down' || !email.good
      ? 'down'
      : regionsBad
        ? 'partial'
        : 'up';
  const title =
    state === 'up'
      ? 'All systems operational'
      : state === 'down'
        ? 'Some systems need attention'
        : state === 'partial'
          ? regionsDown > 0
            ? 'A region needs attention'
            : `${regionsMissing} region${regionsMissing === 1 ? '' : 's'} not checked`
          : 'Checking…';
  const detail = status
    ? `Version ${status.version} · checked ${new Date(status.checkedAt).toLocaleTimeString()}${
        regionsBad ? ` · ${status.checkedServers}/${status.totalServers} regions checked` : ''
      }`
    : 'One moment.';
  return { state, title, detail, email, regionsDown, regionsMissing, regionsBad };
}

function regionRow(server) {
  const label =
    server.state === 'up'
      ? server.here
        ? 'You are here'
        : 'Operational'
      : server.state === 'down'
        ? 'Outage'
        : 'Not checked';
  const color =
    server.state === 'up'
      ? '#57f287'
      : server.state === 'down'
        ? '#fa777c'
        : '#949ba4';
  return `<li class="p-region">
    <div class="p-region-top">
      <span class="p-dot p-dot-${escapeHtml(server.state)}" aria-hidden="true"></span>
      <span class="p-region-name">${escapeHtml(server.name)}</span>
      <span class="p-region-state" style="color: ${color}">${label}</span>
    </div>
    <p class="p-region-meta">${escapeHtml(server.blurb || 'A machine near you')} · ${escapeHtml(server.code)}${server.rttMs !== null && !server.here ? ` · ${server.rttMs} ms` : ''}</p>
  </li>`;
}

function serviceRow(id, label, value, tone = 'plain') {
  return `<div class="p-service">
    <span class="p-service-name">${escapeHtml(label)}</span>
    <span id="${id}" class="p-service-value${tone === 'good' ? ' good' : tone === 'bad' ? ' bad' : ''}">${escapeHtml(value)}</span>
  </div>`;
}

function formatUptime(seconds) {
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hours`;
  return `${Math.floor(hours / 24)} days`;
}

export function statusPage(status = null) {
  const summary = statusSummary(status);
  const data = status?.data;
  const email = summary.email;
  const regions = status?.servers ?? [];
  const body = `
      <h1>Cove Status</h1>
      <p class="p-lede" style="margin-left:0">Live health of the app, voice rooms, regions and sign-in email. This page refreshes every minute. Account counts come from the last server start, so the free database can sleep.</p>
      <div id="status-card" class="p-status-card p-${escapeHtml(summary.state)}" role="status">
        <span id="status-icon" class="p-status-icon" aria-hidden="true">${summary.state === 'up' ? '✓' : '!'}</span>
        <div class="min-w-0">
          <p id="status-title" class="p-status-title">${escapeHtml(summary.title)}</p>
          <p id="status-detail" class="p-status-detail">${escapeHtml(summary.detail)}</p>
        </div>
      </div>
      <section id="status-regions-panel" class="p-panel-dark" aria-labelledby="servers-title"${regions.length ? '' : ' hidden'}>
        <h2 id="servers-title">Where Cove runs</h2>
        <p id="status-region-summary">${
          status?.regionName
            ? `The nearest machine answers you; this one was ${escapeHtml(status.regionName)}.`
            : 'The nearest machine answers each visitor.'
        } ${status ? `Checked ${status.checkedServers} of ${status.totalServers} places.` : ''}</p>
        <ul id="status-regions" class="p-regions">${regions.map(regionRow).join('')}</ul>
        <p class="mt-3" style="color:#80848e;font-size:0.72rem">A check can be a few seconds old. Cove keeps each answer for a few seconds so a far machine is not asked again and again.</p>
      </section>
      <h2 style="margin:1.5rem 0 0;font-size:0.92rem">Services</h2>
      <div class="p-services">
        ${serviceRow('svc-app', 'App and API', status ? 'Operational' : 'Checking…', status ? 'good' : 'plain')}
        ${serviceRow('svc-db', 'Database at last start', status ? (status.database === 'up' ? 'Operational' : 'Outage') : 'Checking…', status ? (status.database === 'up' ? 'good' : 'bad') : 'plain')}
        ${serviceRow('svc-users', 'Accounts', data ? String(data.users) : '—')}
        ${serviceRow('svc-guilds', 'Servers', data ? String(data.guilds) : '—')}
        ${serviceRow('svc-messages', 'Messages', data ? String(data.messages) : '—')}
        ${serviceRow('svc-connections', 'Open connections', status ? String(status.socket.connections) : '—')}
        ${serviceRow('svc-voice', 'Voice rooms in use', status ? String(status.voiceRooms) : '—')}
        ${serviceRow('svc-email', 'Sign-in email', email.value, email.good ? 'good' : 'bad')}
      </div>
      <p id="status-counts" class="mt-2" style="color:#80848e;font-size:0.72rem"${status?.countsAt ? '' : ' hidden'}>${status?.countsAt ? `Counts last updated ${escapeHtml(new Date(status.countsAt).toLocaleString())}.` : ''}</p>
      <div id="status-email-alert" class="p-notice p-notice-error"${!email.good ? '' : ' hidden'}>
        <strong>${escapeHtml(email.title)}</strong>
        <span>${escapeHtml(email.body)}${status?.email?.lastSend ? ` Last try: ${escapeHtml(new Date(status.email.lastSend.at).toLocaleString())}.` : ''}</span>
      </div>
      <p id="status-uptime" style="margin:1.3rem 0 0;color:#80848e;font-size:0.78rem">${status ? `The app has been running for ${formatUptime(status.uptimeSeconds)}.` : ''} If something looks wrong, send a private message from the <a href="/contact">contact page</a>.</p>
      <nav class="p-legal-nav" aria-label="Page links">
        <a href="/rules">Rules</a>
        <a href="/terms">Terms</a>
        <a href="/privacy">Privacy</a>
        <a href="/contact">Contact</a>
        <a href="/app">Open Cove</a>
      </nav>`;
  return publicPage({
    title: 'Status — Cove',
    description: DESCRIPTIONS['/status'],
    path: '/status',
    body,
    scripts: '<script src="/public-pages.js" defer></script>',
  });
}

export function legalPage(pathname) {
  const doc = LEGAL_DOCS[pathname];
  if (!doc) return null;
  const withEmail = (line) => String(line).replaceAll('support@covevoice.com', SUPPORT_EMAIL);
  const body = `
      <article class="p-legal">
        <h1>${escapeHtml(doc.title)}</h1>
        <p class="p-lede" style="margin-left:0">${escapeHtml(withEmail(doc.intro))}</p>
        ${doc.sections
          .map(
            (section) => `<section>
              <h2>${escapeHtml(section.heading)}</h2>
              <ul>${section.body.map((line) => `<li>${escapeHtml(withEmail(line))}</li>`).join('')}</ul>
            </section>`,
          )
          .join('')}
        <nav class="p-legal-nav" aria-label="Legal pages">
          ${Object.entries(LEGAL_DOCS)
            .map(
              ([href, item]) =>
                `<a href="${href}"${href === pathname ? ' style="color:#f2f3f5"' : ''}>${escapeHtml(item.title)}</a>`,
            )
            .join('')}
          <span class="ml-auto">Questions: <a href="/contact">contact page</a> · <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}">${escapeHtml(SUPPORT_EMAIL)}</a></span>
          <a href="/status">Status</a>
        </nav>
      </article>`;
  return publicPage({
    title: `${doc.title} — Cove`,
    description: DESCRIPTIONS[pathname],
    path: pathname,
    body,
  });
}
