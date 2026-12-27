// Shared display content for the public pages. The server page and the old
// React fallback read the same lists, so wording and prices cannot drift.

/** Plan cards, in the order the public page shows them. Limits live in billing.mjs. */
export const SHOWN_PLANS = [
  {
    id: 'free',
    name: 'Cove Free',
    priceCents: 0,
    servers: 5,
    blurb: 'Everything you need to talk with friends.',
    features: [
      '5 servers you own',
      'Voice rooms and screen share',
      '10 MB pictures and files',
      'One year of message search',
      'Unlimited direct messages',
    ],
  },
  {
    id: 'plus',
    name: 'Cove Plus',
    priceCents: 500,
    servers: 10,
    blurb: 'More room for your groups and projects.',
    features: [
      '10 servers you own',
      'Voice rooms and screen share',
      '20 MB files, 10 MB pictures',
      'Three years of message search',
      'A Plus badge on your profile',
      'Unlimited direct messages',
    ],
  },
  {
    id: 'pro',
    name: 'Cove Pro',
    priceCents: 1000,
    servers: 25,
    blurb: 'For busy communities and small teams.',
    features: [
      '25 servers you own',
      'Voice rooms and screen share',
      '30 MB files, 10 MB pictures',
      'Search every message, with no time limit',
      'A Pro badge on your profile',
      'Unlimited direct messages',
    ],
  },
];

/** One-time gift amounts in cents. */
export const DONATION_AMOUNTS = [300, 500, 1000, 2500];

/** Help topics for /support. `icon` names the React fallback icon. */
export const HELP_LINKS = [
  {
    href: '/faq',
    title: 'Questions and answers',
    body: 'Accounts, voice, privacy, uploads and the Windows app.',
    icon: 'help',
  },
  {
    href: '/plans',
    title: 'Plans and limits',
    body: 'What each plan adds, and where to change it.',
    icon: 'plans',
  },
  {
    href: '/import',
    title: 'Move from Discord',
    body: 'Read the six import steps and what comes over.',
    icon: 'import',
  },
  {
    href: '/download',
    title: 'Windows app',
    body: 'Download Cove or let the app update itself.',
    icon: 'download',
  },
  {
    href: '/faq',
    title: 'Voice and screen share',
    body: 'Microphone, speakers, and screen sharing help.',
    icon: 'voice',
  },
  {
    href: '/contact',
    title: 'Contact the operator',
    body: 'Report a problem or ask a private question.',
    icon: 'contact',
  },
];

/** Topics for the private contact form. */
export const CONTACT_TOPICS = [
  { value: 'privacy', label: 'Privacy: a copy of my data, a correction, or deletion' },
  { value: 'rules', label: 'Rules: report something, or ask about a decision' },
  { value: 'terms', label: 'Terms: a question about the terms of service' },
  { value: 'security', label: 'Security: a bug or a break-in' },
  { value: 'other', label: 'Something else' },
];

/** One-time gift page links. */
export const DONATE_LINKS = [
  { href: '/faq', label: 'Questions about Cove' },
  { href: '/contact', label: 'Ask the operator' },
  { href: '/plans', label: 'See paid plans' },
  { href: '/support', label: 'Get help' },
];

/** Wording shared by the server pages and the React fallback pages. */
export const PLANS_COPY = {
  kicker: 'Plans',
  title: 'More room, when your group grows.',
  intro:
    'Every plan includes chat, voice and screen share. Paid plans add servers, larger uploads, longer search and a profile badge.',
  accountTitle: 'Plans belong to an account.',
  accountBody: 'Make a free account first. You can upgrade or cancel at any time.',
  signedInBody: 'See every limit and change your plan in Account settings.',
  unknownTitle: 'Your plan is in your account.',
  unknownBody: 'We could not read your plan just now. Open Account settings to see it.',
  manageLabel: 'Manage your plan',
  createLabel: 'Create a free account',
};

export const SUPPORT_COPY = {
  kicker: 'Support',
  title: 'How can we help?',
  intro: 'Pick a topic. If the answer is not here, send a private message to the operator.',
  messageCta: 'Send a private message',
  statusCta: 'Check the service status',
  giftQuestion: 'Want to help pay for the machines?',
  giftCta: 'Make a one-time gift',
};

export const DONATE_COPY = {
  kicker: 'Donate',
  title: 'Give once. Keep Cove small.',
  intro:
    'Cove is free to use. A one-time gift helps pay for the machines, the domain and the work behind it. There is no subscription.',
  amountTitle: 'Pick an amount',
  stripeNote:
    'Stripe handles the card. Cove never sees your card number, and nothing is charged again later.',
  thanks: 'Thank you. Your gift helps keep Cove online.',
  cancelled: 'The donation was cancelled. Nothing was charged.',
  cardNote: 'One-time card payment. No account needed, and no subscription.',
};

export const CONTACT_COPY = {
  title: 'Contact the operator',
  pageTitle: 'Contact the operator — Cove',
  placeholder: 'Say what happened, with dates and usernames if they matter.',
  note:
    'You must be signed in to send this, so the operator can answer you and so the form cannot be flooded. Messages are limited to three a day. This is not a public support desk: use the Report button for a person or a message, so the evidence is saved too.',
  sendLabel: 'Send privately',
  sentTitle: 'Message sent.',
  sentBody:
    'The operator reads it and answers when there is something to say. Data requests are handled within 30 days, as the privacy notice says.',
};

/** Split the contact intro around the support email link. */
export function contactIntroParts(operatorName) {
  return {
    before: `This instance is run by ${operatorName}, the data controller. This is a private message that only the operator can read. No other user can see it, and it is never shown on your profile. You can also write to `,
    after: '.',
  };
}

export const STATUS_COPY = {
  title: 'Cove Status',
  intro:
    'Live health of the app, voice rooms, regions and sign-in email. This page refreshes every minute. Account counts come from the last server start, so the free database can sleep.',
};

/** @param {number} cents */
export function planPrice(cents) {
  return cents === 0 ? 'Free' : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}
