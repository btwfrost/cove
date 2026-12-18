// Server-rendered public pages: plans, support, donate, contact, status and
// the legal pages. Each one is complete HTML without the app bundle, so a
// search engine and a slow phone read the whole page in one request. The few
// controls that need the API use one small page helper from public/.

import { page } from './pages.mjs';
import { PLANS } from './billing.mjs';
import {
  CONTACT_COPY,
  CONTACT_TOPICS,
  DONATE_COPY,
  DONATE_LINKS,
  DONATION_AMOUNTS,
  HELP_LINKS,
  PLANS_COPY,
  STATUS_COPY,
  SUPPORT_COPY,
  contactIntroParts,
  planPrice,
} from '../shared/publicContent.js';
import { LEGAL_DOCS } from '../shared/legal.js';
import { OPERATOR_NAME, SUPPORT_EMAIL } from './instance.mjs';
import { PUBLIC_CSS_HREF } from './publicCss.mjs';
import {
  countsText,
  emailAlertBody,
  peerView,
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
    'Live health of Cove: the app, the database, open connections, voice rooms and peer machines, refreshed every minute.',
  '/rules':
    'The short rules for Cove: no harassment, no spam, no illegal content, no scraping. How to report a message or a person to the operator.',
  '/terms':
    'What you agree to when you use Cove: your account, your content, fair use, the MIT licence for the code, and how the service can change.',
  '/privacy':
    'What Cove stores, where it sits, how long it stays, the cookie-free Umami analytics, and how to ask for a copy or for deletion: messages, pictures, sign-in and technical logs.',
};

// The query version comes from the CSS file contents, so a CSS edit always
// reaches browsers even behind the one-year immutable cache.
const PUBLIC_CSS = `<link rel="stylesheet" href="${PUBLIC_CSS_HREF}" />`;
const publicScript = (name) => `<script type="module" src="/public-${name}.js"></script>`;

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

function planCards(signedIn, currentPlan) {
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
        : !signedIn
          ? 'Make an account to upgrade'
          : currentPlan === null
            ? 'Manage in Account'
            : currentPlan === plan.id
              ? 'Current plan'
              : `Choose ${plan.name}`;
      return `<article class="p-card${plan.id === 'plus' ? ' p-card-hot' : ''}">
        ${plan.id === 'plus' ? '<span class="p-badge">Most popular</span>' : ''}
        <h2>${escapeHtml(plan.name)}</h2>
        <p class="p-muted">${escapeHtml(plan.blurb)}</p>
        <p class="p-price"><strong>${planPrice(plan.priceCents)}</strong>${paid ? '<span> / month</span>' : ''}</p>
        <ul class="p-list">${plan.features.map((feature) => `<li>${escapeHtml(feature)}</li>`).join('')}</ul>
        <a class="p-btn${plan.id === 'plus' ? ' p-btn-main' : ''}" href="${href}">${escapeHtml(action)}</a>
      </article>`;
    })
    .join('');
}

export function plansPage({ signedIn = false, currentPlan = 'free', planKnown = true } = {}) {
  const known = signedIn && planKnown && Boolean(PLANS[currentPlan]);
  const planKey = known ? currentPlan : 'free';
  const currentName = PLANS[planKey].name;
  const body = `
      <section class="p-hero">
        <p class="p-kicker">${escapeHtml(PLANS_COPY.kicker)}</p>
        <h1>${escapeHtml(PLANS_COPY.title)}</h1>
        <p class="p-lede">${escapeHtml(PLANS_COPY.intro)}</p>
      </section>
      <section class="p-grid p-plans" aria-label="Plans">${planCards(signedIn, known ? planKey : null)}</section>
      <section class="p-cta-card">
        <div>
          <p class="p-card-title">${
            signedIn
              ? known
                ? `You are on ${escapeHtml(currentName)}.`
                : escapeHtml(PLANS_COPY.unknownTitle)
              : escapeHtml(PLANS_COPY.accountTitle)
          }</p>
          <p class="p-muted">${
            signedIn
              ? known
                ? escapeHtml(PLANS_COPY.signedInBody)
                : escapeHtml(PLANS_COPY.unknownBody)
              : escapeHtml(PLANS_COPY.accountBody)
          }</p>
        </div>
        <a href="${signedIn ? '/settings/account' : '/app?mode=register'}" class="p-btn p-btn-main">${
          signedIn ? `${escapeHtml(PLANS_COPY.manageLabel)} →` : `${escapeHtml(PLANS_COPY.createLabel)} →`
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

export function supportPage() {
  const body = `
      <section class="p-hero">
        <p class="p-kicker">${escapeHtml(SUPPORT_COPY.kicker)}</p>
        <h1>${escapeHtml(SUPPORT_COPY.title)}</h1>
        <p class="p-lede">${escapeHtml(SUPPORT_COPY.intro)}</p>
      </section>
      <section class="p-grid p-grid-3" aria-label="Help topics">
        ${HELP_LINKS.map(
          ({ href, title, body: copy }) => `<a class="p-link-card" href="${href}">
            <span class="p-card-title">${escapeHtml(title)}</span>
            <span class="p-card-body">${escapeHtml(copy)}</span>
            <span class="p-card-open">Open →</span>
          </a>`,
        ).join('')}
      </section>
      <section class="p-cta-card">
        <a href="/contact" class="p-btn p-btn-main">${escapeHtml(SUPPORT_COPY.messageCta)}</a>
        <a href="/status" class="p-btn">${escapeHtml(SUPPORT_COPY.statusCta)} →</a>
      </section>
      <p class="p-small-center">${escapeHtml(SUPPORT_COPY.giftQuestion)} <a href="/donate">${escapeHtml(SUPPORT_COPY.giftCta)}</a>.</p>`;
  return publicPage({
    title: 'Support — Cove',
    description: DESCRIPTIONS['/support'],
    path: '/support',
    body,
    scripts: publicScript('support'),
  });
}

export function donatePage({ donated = false, cancelled = false } = {}) {
  const notice = donated ? DONATE_COPY.thanks : cancelled ? DONATE_COPY.cancelled : '';
  const body = `
      <section class="p-hero">
        <p class="p-kicker">${escapeHtml(DONATE_COPY.kicker)}</p>
        <h1>${escapeHtml(DONATE_COPY.title)}</h1>
        <p class="p-lede">${escapeHtml(DONATE_COPY.intro)}</p>
      </section>
      <p id="donate-notice" class="p-notice" role="status"${notice ? '' : ' hidden'}>${escapeHtml(notice)}</p>
      <section class="p-panel" aria-labelledby="donate-amount-title">
        <h2 id="donate-amount-title">${escapeHtml(DONATE_COPY.amountTitle)}</h2>
        <p class="p-muted">${escapeHtml(DONATE_COPY.stripeNote)}</p>
        <div class="p-gifts">
          ${DONATION_AMOUNTS.map(
            (cents) => `<button type="button" class="p-gift" data-amount="${cents}">$${cents / 100}</button>`,
          ).join('')}
        </div>
      </section>
      <section class="p-grid p-grid-3" style="margin-top: 1rem">
        ${DONATE_LINKS.map(
          ({ href, label }) =>
            `<a class="p-link-card" href="${href}"><span class="p-card-title">${escapeHtml(label)}</span><span class="p-card-open">Open →</span></a>`,
        ).join('')}
      </section>`;
  return publicPage({
    title: 'Donate to Cove',
    description: DESCRIPTIONS['/donate'],
    path: '/donate',
    body,
    scripts: publicScript('donate'),
  });
}

export function contactPage() {
  const intro = contactIntroParts(OPERATOR_NAME);
  const body = `
      <section class="p-hero" style="text-align:left; margin-left:0">
        <h1>${escapeHtml(CONTACT_COPY.title)}</h1>
        <p class="p-lede" style="margin-left:0">${escapeHtml(intro.before)}<a href="mailto:${escapeHtml(SUPPORT_EMAIL)}">${escapeHtml(SUPPORT_EMAIL)}</a>${escapeHtml(intro.after)}</p>
      </section>
      <form id="contact-form" class="p-form" novalidate>
        <fieldset class="p-fieldset">
          <legend>Topic</legend>
          <div class="p-topics">
            ${CONTACT_TOPICS.map(
              ({ value, label }, index) =>
                `<button type="button" class="p-topic" data-topic="${value}" aria-pressed="${index === 0 ? 'true' : 'false'}">${escapeHtml(label)}</button>`,
            ).join('')}
          </div>
        </fieldset>
        <label class="p-label" for="contact-message">Your message <span id="contact-count">0 / 4000</span></label>
        <textarea class="p-input" id="contact-message" name="message" rows="6" maxlength="4000" required placeholder="${escapeHtml(CONTACT_COPY.placeholder)}"></textarea>
        <div class="p-note">${escapeHtml(CONTACT_COPY.note)}</div>
        <div class="p-actions">
          <div class="p-actions-links">
            <a href="/rules">Rules</a>
            <a href="/terms">Terms</a>
            <a href="/privacy">Privacy</a>
          </div>
          <button type="submit" id="contact-send" class="p-btn p-btn-main" disabled>${escapeHtml(CONTACT_COPY.sendLabel)}</button>
        </div>
        <p id="contact-status" class="p-notice" role="status" hidden></p>
      </form>`;
  return publicPage({
    title: CONTACT_COPY.pageTitle,
    description: DESCRIPTIONS['/contact'],
    path: '/contact',
    body,
    scripts: publicScript('contact'),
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
  const peer = peerView(status, false);
  const counts = countsText(status?.countsAt);
  const body = `
      ${status ? `<div id="status-data" hidden data-status="${escapeHtml(JSON.stringify(status))}"></div>` : ''}
      <h1>${escapeHtml(STATUS_COPY.title)}</h1>
      <p class="p-lede" style="margin-left:0">${escapeHtml(STATUS_COPY.intro)}</p>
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
      <section id="status-peers-panel" class="p-panel-dark" aria-labelledby="peers-title">
        <div class="p-panel-head">
          <div class="min-w-0">
            <h2 id="peers-title">Peer health</h2>
            <p id="status-peer-summary">${escapeHtml(peer.summary)}</p>
          </div>
          <span id="status-peer-badge" class="p-peer-badge${peer.tone === 'good' ? ' good' : peer.tone === 'bad' ? ' bad' : ''}">${escapeHtml(peer.label)}</span>
        </div>
        <div id="status-peer-rows" class="p-services">
          ${peer.rows.map((row) => serviceRow(row.id, row.label, row.value, row.tone)).join('\n          ')}
        </div>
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
    scripts: publicScript('status'),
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
