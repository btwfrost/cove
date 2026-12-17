// Server-rendered public pages: plans, support, donate, contact, status and
// the legal pages. Each one is complete HTML without the app bundle, so a
// search engine and a slow phone read the whole page in one request. The few
// controls that need the API use the small shared module in public/public-pages.js.

import { page } from './pages.mjs';
import { PLANS, DONATION_AMOUNTS } from './billing.mjs';
import { LEGAL_DOCS } from '../shared/legal.js';
import { OPERATOR_NAME, SUPPORT_EMAIL } from './instance.mjs';
import {
  countsText,
  emailAlertBody,
  regionSummaryText,
  regionView,
  serviceRows,
  statusSummary,
  uptimeSentence,
} from '../shared/statusView.js';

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

// Bump the version when public-pages.css changes, so a long browser cache
// picks up the new file.
const PUBLIC_CSS = '<link rel="stylesheet" href="/public-pages.css?v=1" />';
const PUBLIC_SCRIPT = '<script type="module" src="/public-pages.js"></script>';

function publicPage({ title, description, path, canonical, body, scripts = '' }) {
  return page({
    title,
    description,
    path,
    canonical: canonical ?? path,
    body: `${body}${scripts ? `\n${scripts}` : ''}`,
    chrome: 'public',
    head: PUBLIC_CSS,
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
    scripts: PUBLIC_SCRIPT,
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
    scripts: PUBLIC_SCRIPT,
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
    scripts: PUBLIC_SCRIPT,
  });
}

function regionRow(server) {
  const view = regionView(server);
  return `<li class="p-region">
    <div class="p-region-top">
      <span class="p-dot" style="background: ${view.dot}" aria-hidden="true"></span>
      <span class="p-region-name">${escapeHtml(server.name)}</span>
      <span class="p-region-state" style="color: ${view.color}">${escapeHtml(view.label)}</span>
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

export function statusPage(status = null) {
  const summary = statusSummary(status);
  const email = summary.email;
  const regions = status?.servers ?? [];
  const rows = serviceRows(status, false);
  const counts = countsText(status?.countsAt);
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
        <p id="status-region-summary">${escapeHtml(regionSummaryText(status))}</p>
        <ul id="status-regions" class="p-regions">${regions.map(regionRow).join('')}</ul>
        <p class="mt-3" style="color:#80848e;font-size:0.72rem">A check can be a few seconds old. Cove keeps each answer for a few seconds so a far machine is not asked again and again.</p>
      </section>
      <h2 style="margin:1.5rem 0 0;font-size:0.92rem">Services</h2>
      <div class="p-services">
        ${rows.map((row) => serviceRow(row.id, row.label, row.value, row.tone)).join('\n        ')}
      </div>
      <p id="status-counts" class="mt-2" style="color:#80848e;font-size:0.72rem"${counts ? '' : ' hidden'}>${escapeHtml(counts)}</p>
      <div id="status-email-alert" class="p-notice p-notice-error"${!email.good ? '' : ' hidden'}>
        <strong>${escapeHtml(email.title)}</strong>
        <span>${escapeHtml(emailAlertBody(status, email))}</span>
      </div>
      <p id="status-uptime" style="margin:1.3rem 0 0;color:#80848e;font-size:0.78rem">${escapeHtml(uptimeSentence(status))} If something looks wrong, send a private message from the <a href="/contact">contact page</a>.</p>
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
    scripts: PUBLIC_SCRIPT,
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
