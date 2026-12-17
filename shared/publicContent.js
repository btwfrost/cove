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
      '20 MB pictures and files',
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
      '30 MB pictures and files',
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

/** @param {number} cents */
export function planPrice(cents) {
  return cents === 0 ? 'Free' : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}
