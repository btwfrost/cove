import { useEffect } from 'react';
import {
  ArrowRight,
  HelpCircle,
  KeyRound,
  MessageCircleQuestion,
  Mic,
  Server,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { PublicShell } from './shared';

const HELP_LINKS = [
  {
    href: '/faq',
    title: 'Questions and answers',
    body: 'Accounts, voice, privacy, uploads and the Windows app.',
    icon: MessageCircleQuestion,
  },
  {
    href: '/plans',
    title: 'Plans and limits',
    body: 'What each plan adds, and where to change it.',
    icon: Sparkles,
  },
  {
    href: '/import',
    title: 'Move from Discord',
    body: 'Read the six import steps and what comes over.',
    icon: Server,
  },
  {
    href: '/download',
    title: 'Windows app',
    body: 'Download Cove or let the app update itself.',
    icon: Wrench,
  },
  {
    href: '/faq',
    title: 'Voice and screen share',
    body: 'Microphone, speakers, and screen sharing help.',
    icon: Mic,
  },
  {
    href: '/contact',
    title: 'Contact the operator',
    body: 'Report a problem or ask a private question.',
    icon: KeyRound,
  },
];

/** The help page at /support. The ? buttons in the app always land here. */
export function SupportPage() {
  useEffect(() => {
    document.title = 'Support — Cove';
    window.scrollTo(0, 0);
    // Old donation return links went to /support. Send them to their own page.
    const params = new URLSearchParams(window.location.search);
    if (params.has('donation') || window.location.hash === '#donate') {
      window.location.replace(`/donate${params.size ? `?${params}` : ''}`);
    }
  }, []);

  return (
    <PublicShell
      kicker="Support"
      title="How can we help?"
      intro="Pick a topic. If the answer is not here, send a private message to the operator."
    >
      <section className="mt-6 grid gap-2 sm:grid-cols-2 lg:grid-cols-3" aria-label="Help topics">
        {HELP_LINKS.map((entry) => {
          const Icon = entry.icon;
          return (
            <a
              key={`${entry.href}:${entry.title}`}
              href={entry.href}
              className="group rounded-lg border border-ink-700 bg-ink-850 p-4 transition hover:border-tide-500/40 hover:bg-ink-800"
            >
              <p className="flex items-center gap-2 text-sm font-semibold text-white">
                <Icon size={16} className="text-tide-300" />
                {entry.title}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-slate-400">{entry.body}</p>
              <span className="mt-2 inline-flex items-center gap-1 text-[11px] text-slate-500 transition group-hover:text-tide-200">
                Open <ArrowRight size={12} />
              </span>
            </a>
          );
        })}
      </section>

      <section className="mt-4 grid gap-2 rounded-lg border border-ink-700 bg-ink-850 p-4 sm:grid-cols-2">
        <a
          href="/contact"
          className="flex items-center justify-center gap-2 rounded-[3px] bg-tide-400 px-4 py-3 text-sm font-semibold text-white transition hover:bg-tide-500"
        >
          <HelpCircle size={16} /> Send a private message
        </a>
        <a
          href="/status"
          className="flex items-center justify-center gap-2 rounded-[4px] border border-ink-600 px-4 py-3 text-sm font-semibold text-slate-200 transition hover:bg-ink-700"
        >
          Check the service status <ArrowRight size={15} />
        </a>
      </section>

      <p className="mt-5 text-center text-xs text-slate-500">
        Want to help pay for the machines?{' '}
        <a href="/donate" className="underline hover:text-slate-300">
          Make a one-time gift
        </a>
        .
      </p>
    </PublicShell>
  );
}
