import { useEffect } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Logo } from './ui';

const UPDATED = '11 December 2026';
const CONTACT = 'support@covevoice.com';

type Doc = { title: string; intro: string; sections: { heading: string; body: string[] }[] };

const RULES: Doc = {
  title: 'Community rules',
  intro:
    'Cove is a place for people to talk and play together. These rules keep it usable. Breaking them can cost you your account.',
  sections: [
    {
      heading: 'Do not post',
      body: [
        'Hate, threats or calls for violence against a person or group.',
        'Harassment, stalking, doxxing or sharing someone else’s private data.',
        'Sexual content, or any sexual content that involves minors. This is reported to the authorities.',
        'Spam, scams, phishing, malware or mass advertising.',
        'Content that breaks the law where you live or where the server is hosted.',
      ],
    },
    {
      heading: 'Do not abuse the service',
      body: [
        'Do not try to break in, probe, flood or overload Cove or other people’s networks.',
        'Do not scrape the service or automate account creation.',
        'Do not evade a ban or a rate limit with a second account.',
        'Do not upload or stream other people’s copyrighted work without permission.',
      ],
    },
    {
      heading: 'Voice',
      body: [
        'Do not record a voice call without telling everyone in the room.',
        'Do not use voice to harass or to play content that breaks these rules.',
      ],
    },
    {
      heading: 'Reporting',
      body: [
        'Every message has a Report button, and you can report a person from your account settings.',
        'Reports are read by the operator of this instance. You get a short confirmation and your report is stored with the time and the reason you gave.',
        'Reports are private. The person you report is not told who reported them.',
        'Abuse of the report button is itself a breach of these rules.',
      ],
    },
  ],
};

const TERMS: Doc = {
  title: 'Terms of service',
  intro: `These terms cover your use of Cove at covevoice.com. By making an account you agree to them. Last updated ${UPDATED}.`,
  sections: [
    {
      heading: 'The service',
      body: [
        'Cove is a chat and voice service run by one operator. It is offered as it is, without a promise of uptime.',
        'The code is open source under the MIT licence. The licence covers the code, not the Cove name, logo or the hosted service.',
      ],
    },
    {
      heading: 'Your account',
      body: [
        'You must be at least 13 years old, or the minimum age in your country, whichever is higher.',
        'Give true information, keep your password private, and turn on two-factor if you can.',
        'You are responsible for what happens on your account. Tell us at once if someone else uses it.',
      ],
    },
    {
      heading: 'Your content',
      body: [
        'You keep ownership of the messages you write. You give the operator permission to store and show them to the people you send them to.',
        'You must have the right to post what you post.',
        'The operator may remove content or close an account that breaks the rules or the law.',
      ],
    },
    {
      heading: 'Acceptable use',
      body: [
        'The community rules are part of these terms. Read them.',
        'Do not attack the service, other users, or the network it runs on.',
        'Do not use Cove for illegal activity.',
      ],
    },
    {
      heading: 'Ending your use',
      body: [
        'You may stop using Cove at any time. Ask for your account to be deleted and your data goes with it.',
        'The operator may suspend or close an account that breaks these terms, with or without notice when there is a risk to other people.',
      ],
    },
    {
      heading: 'Limits of responsibility',
      body: [
        'The service is provided “as is”. To the extent the law allows, the operator is not liable for lost data, lost messages, or damage that comes from using Cove.',
        'Voice runs peer to peer. Audio goes between the browsers in a room, and the operator does not control that path.',
        'Nothing here limits rights you have under consumer law that cannot be excluded.',
      ],
    },
    {
      heading: 'Changes and law',
      body: [
        'These terms can change. A change is announced on this page with a new date. If you keep using Cove after that, you accept it.',
        'These terms are governed by the law of the operator’s country of residence, without affecting your local consumer rights.',
        `Questions or complaints: ${CONTACT}.`,
      ],
    },
  ],
};

const PRIVACY: Doc = {
  title: 'Privacy notice',
  intro: `This page says what Cove stores, why, and how to get it removed. Last updated ${UPDATED}.`,
  sections: [
    {
      heading: 'What we store',
      body: [
        'Account: username, display name, a bcrypt hash of your password (never the password), avatar colour, status, accent colour, bio, and — if you turn it on — your two-factor secret and hashed recovery codes.',
        'Content: your messages, reactions, the servers and channels you make, friend requests, direct messages and voice room joins.',
        'Safety: reports you send, with the reason, the time, and the ids involved.',
        'Sign-in: a random session token in a cookie. It is not linked to your IP address.',
      ],
    },
    {
      heading: 'What we do not store',
      body: [
        'Voice audio. It travels between the browsers in a room. A relay only passes encrypted packets and does not record them.',
        'Your password in readable form. It cannot be read back, only compared.',
        'Payment details. Cove has no payments.',
      ],
    },
    {
      heading: 'Why we use it',
      body: [
        'To run the service: show your messages, keep you signed in, and let friends find you by username.',
        'To keep people safe: catch spam and abuse, act on reports, and stop attacks with rate limits and a bot check.',
        'We do not sell your data and we do not run advertising.',
      ],
    },
    {
      heading: 'Who processes it',
      body: [
        'Cloudflare: DNS, the CDN in front of the site, the Turnstile bot check, and the optional TURN relay.',
        'Fly.io: the server that runs the app.',
        'Neon: the Postgres database that holds the data above.',
        'Google Fonts: served from Google’s servers. Your browser sends its IP address there when the page loads a font.',
      ],
    },
    {
      heading: 'How long',
      body: [
        'Messages stay until you delete them, or until your account or the server that holds them is deleted.',
        'Sessions expire after 30 days, or as soon as you sign out.',
        'Reports are kept while an account is open so that a pattern of abuse can be seen.',
        'Expired sessions and login challenges are removed automatically.',
      ],
    },
    {
      heading: 'Your choices',
      body: [
        'You can change your display name, bio and colours at any time in Account settings.',
        'You can turn two-factor on or off, and see your recovery codes when you set it up.',
        'To export or delete your account and the data in it, use the Report button on any of your own messages or ask the operator from the address on this page. This is done within 30 days.',
        `Requests: ${CONTACT}.`,
      ],
    },
    {
      heading: 'Cookies and children',
      body: [
        'Cove sets one cookie: the session cookie. It is HttpOnly, SameSite=Lax, and Secure on https. There are no tracking cookies.',
        'The Cloudflare Turnstile widget may set its own cookie on the sign-up page to tell humans from bots.',
        'Cove is not for children under 13. If you believe a child made an account, tell us and it will be closed.',
      ],
    },
    {
      heading: 'Where the data is',
      body: [
        'The database is in the European Union (AWS eu-west-2, London) and the app server is in London.',
        'By using Cove you agree that your data may be handled outside your own country, with the safeguards the providers above offer.',
        'You may ask for a copy of your data, or for it to be corrected or deleted.',
      ],
    },
  ],
};

const DOCS: Record<string, Doc> = {
  '/terms': TERMS,
  '/privacy': PRIVACY,
  '/rules': RULES,
};

export function LegalPage({ path }: { path: string }) {
  const doc = DOCS[path] ?? TERMS;

  useEffect(() => {
    document.title = `${doc.title} — Cove`;
    window.scrollTo(0, 0);
  }, [doc]);

  return (
    <div className="min-h-[100dvh] bg-ink-900 px-5 py-10 sm:px-8">
      <div className="mx-auto w-full max-w-3xl">
        <div className="flex items-center justify-between gap-4">
          <a href="/" className="flex items-center gap-2 text-sm text-slate-400 transition hover:text-white">
            <ArrowLeft size={16} /> Back to Cove
          </a>
          <Logo size={30} />
        </div>

        <h1 className="mt-8 font-display text-3xl font-semibold tracking-tight text-white">
          {doc.title}
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-400">{doc.intro}</p>

        <div className="mt-8 space-y-7">
          {doc.sections.map((section) => (
            <section key={section.heading}>
              <h2 className="font-display text-lg font-semibold text-slate-100">{section.heading}</h2>
              <ul className="mt-2 space-y-2">
                {section.body.map((line) => (
                  <li key={line} className="flex gap-2 text-sm leading-relaxed text-slate-400">
                    <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-tide-400" />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <nav className="mt-10 flex flex-wrap gap-4 border-t border-ink-700 pt-5 text-xs text-slate-500">
          {Object.entries(DOCS).map(([href, item]) => (
            <a
              key={href}
              href={href}
              className={`transition hover:text-slate-200 ${href === path ? 'text-slate-200' : ''}`}
            >
              {item.title}
            </a>
          ))}
          <span className="ml-auto">
            Questions: <a className="text-slate-300 hover:text-white" href={`mailto:${CONTACT}`}>{CONTACT}</a>
          </span>
        </nav>
      </div>
    </div>
  );
}
