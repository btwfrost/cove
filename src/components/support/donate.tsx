import { useEffect, useState } from 'react';
import { Heart, Loader2 } from 'lucide-react';
import { api } from '../../lib/api';
import { paymentUrl } from '../../lib/paymentUrl';
import { Button } from '../ui';
import { DONATE_COPY, DONATE_LINKS, DONATION_AMOUNTS } from '../../../shared/publicContent.js';
import { PublicShell } from './shared';

/** Small one-time gifts. This works before sign-in too. */
export function DonateButtons({ compact = false }: { compact?: boolean }) {
  const [busy, setBusy] = useState(0);
  const [error, setError] = useState('');

  async function donate(cents: number) {
    if (busy) return;
    setBusy(cents);
    setError('');
    try {
      const { url } = await api.donate(cents);
      window.location.assign(paymentUrl(url));
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Could not start the donation.');
      setBusy(0);
    }
  }

  return (
    <div>
      <div className={compact ? 'flex flex-wrap gap-2' : 'grid grid-cols-2 gap-2 sm:grid-cols-4'}>
        {DONATION_AMOUNTS.map((cents) => (
          <Button
            key={cents}
            type="button"
            variant="ghost"
            disabled={Boolean(busy)}
            onClick={() => void donate(cents)}
            className="w-full"
          >
            {busy === cents ? <Loader2 size={14} className="animate-spin" /> : <Heart size={14} />}
            ${cents / 100}
          </Button>
        ))}
      </div>
      {error ? <p className="mt-2 text-xs text-rose-300">{error}</p> : null}
      <p className="mt-2 text-[11px] text-slate-500">{DONATE_COPY.cardNote}</p>
    </div>
  );
}

/** The one-time gift page at /donate. It has no plans and no support form. */
export function DonatePage() {
  const query = new URLSearchParams(window.location.search);
  const donated = query.get('donation') === 'thanks';
  const cancelled = query.get('donation') === 'cancelled';
  const [notice, setNotice] = useState('');

  useEffect(() => {
    document.title = 'Donate to Cove';
    window.scrollTo(0, 0);
    if (donated) setNotice(DONATE_COPY.thanks);
    if (cancelled) setNotice(DONATE_COPY.cancelled);
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get('session_id');
    if (donated && sessionId) {
      void api
        .confirmDonation(sessionId)
        .then(() => {
          params.delete('session_id');
          window.history.replaceState({}, '', `/donate${params.size ? `?${params}` : ''}`);
        })
        .catch(() => undefined);
    }
  }, [donated, cancelled]);

  return (
    <PublicShell kicker={DONATE_COPY.kicker} title={DONATE_COPY.title} intro={DONATE_COPY.intro}>
      {notice ? (
        <p
          role="status"
          className="mx-auto mt-6 max-w-xl rounded-lg border border-tide-500/40 bg-tide-500/10 px-4 py-3 text-center text-sm text-tide-100"
        >
          {notice}
        </p>
      ) : null}

      <section className="mx-auto mt-6 max-w-2xl rounded-lg border border-ink-700 bg-ink-850 p-5 sm:p-6">
        <div className="flex items-center gap-2">
          <Heart size={18} className="text-rose-300" />
          <h2 className="font-display text-xl font-semibold text-white">{DONATE_COPY.amountTitle}</h2>
        </div>
        <p className="mt-1 max-w-xl text-sm leading-relaxed text-slate-400">{DONATE_COPY.stripeNote}</p>
        <div className="mt-4">
          <DonateButtons />
        </div>
      </section>

      <section className="mx-auto mt-4 grid max-w-2xl gap-2 text-sm sm:grid-cols-2">
        {DONATE_LINKS.map(({ href, label }) => (
          <a
            key={href}
            href={href}
            className="rounded-lg border border-ink-700 bg-ink-850 px-4 py-3 text-slate-300 transition hover:border-ink-500 hover:text-white"
          >
            {label}
          </a>
        ))}
      </section>
    </PublicShell>
  );
}
