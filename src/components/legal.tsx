import { useEffect } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useApp } from '../lib/store';
import { Logo } from './ui';
import { LEGAL_DOCS } from '../../shared/legal.js';

const CONTACT = '/contact';
const EMAIL = 'support@covevoice.com';

export function LegalPage({ path }: { path: string }) {
  const doc = LEGAL_DOCS[path] ?? LEGAL_DOCS['/terms'];
  const supportEmail = useApp((state) => state.supportEmail) || EMAIL;
  const withEmail = (line: string) => line.replaceAll(EMAIL, supportEmail);

  useEffect(() => {
    document.title = `${doc.title} — Cove`;
    window.scrollTo(0, 0);
  }, [doc]);

  return (
    <div className="public-page min-h-[100dvh] bg-ink-900 px-5 py-10 sm:px-8">
      <a className="public-skip-link" href="#main">
        Skip to content
      </a>
      <main id="main" tabIndex={-1} className="public-main mx-auto w-full max-w-3xl">
        <div className="flex items-center justify-between gap-4">
          <a href="/" className="flex items-center gap-2 text-sm text-slate-400 transition hover:text-white">
            <ArrowLeft size={16} /> Back to Cove
          </a>
          <Logo size={30} />
        </div>

        <h1 className="mt-8 font-display text-3xl font-semibold tracking-tight text-white">
          {doc.title}
        </h1>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-400">
          {withEmail(doc.intro)}
        </p>

        <div className="mt-8 space-y-7">
          {doc.sections.map((section) => (
            <section key={section.heading}>
              <h2 className="font-display text-lg font-semibold text-slate-100">{section.heading}</h2>
              <ul className="mt-2 space-y-2">
                {section.body.map((line) => (
                  <li key={line} className="flex gap-2 text-sm leading-relaxed text-slate-400">
                    <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-tide-400" />
                    <span>{withEmail(line)}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <nav className="mt-10 flex flex-wrap gap-4 border-t border-ink-700 pt-5 text-xs text-slate-500">
          {Object.entries(LEGAL_DOCS).map(([href, item]) => (
            <a
              key={href}
              href={href}
              className={`transition hover:text-slate-200 ${href === path ? 'text-slate-200' : ''}`}
            >
              {item.title}
            </a>
          ))}
          <span className="ml-auto">
            Questions:{' '}
            <a className="text-slate-300 hover:text-white" href={CONTACT}>
              contact page
            </a>{' '}
            ·{' '}
            <a className="text-slate-300 hover:text-white" href={`mailto:${supportEmail}`}>
              {supportEmail}
            </a>
          </span>
          <a href="/status" className="transition hover:text-slate-200">
            Status
          </a>
        </nav>
      </main>
    </div>
  );
}
