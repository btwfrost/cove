import { useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import { toast } from '../lib/store';
import { disablePush, enablePush, pushState, pushSupported, type PushState } from '../lib/push';
import { InstallCard } from './installCard';

/** One row in Account: notices that arrive while Cove is closed. */
export function PushToggle() {
  const supported = pushSupported();
  const [state, setState] = useState<PushState>(supported ? 'off' : 'unsupported');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void pushState().then(setState);
  }, []);

  async function toggle() {
    if (busy || state === 'unsupported') return;
    setBusy(true);
    const turningOn = state !== 'on';
    const message = turningOn ? await enablePush() : await disablePush();
    if (message) {
      toast(message, 'error');
    } else {
      setState(turningOn ? 'on' : 'off');
      toast(turningOn ? 'Notices on for this device.' : 'Notices off.', 'info');
    }
    setBusy(false);
  }

  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-sm font-medium text-slate-200">
            <Bell size={14} className="text-slate-400" /> Notices when Cove is closed
          </p>
          <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
            A call, a mention or a direct message arrives as a system notice, even with the
            window shut. On the Windows app, alerts stay on in the notification area.
          </p>
        </div>
        {supported ? (
          <button
            type="button"
            role="switch"
            aria-checked={state === 'on'}
            aria-label="Notices when Cove is closed"
            disabled={busy}
            onClick={() => void toggle()}
            className={`relative mt-0.5 h-6 w-10 shrink-0 rounded-full transition-colors duration-200 ${
              state === 'on' ? 'bg-tide-400' : 'bg-ink-600'
            } ${busy ? 'opacity-60' : ''}`}
          >
            <span
              className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-ink-900 transition-transform duration-200 ease-out ${
                state === 'on' ? 'translate-x-[16px]' : 'translate-x-0'
              }`}
            />
          </button>
        ) : null}
      </div>
      {supported ? null : (
        <p className="mt-2 text-xs text-slate-500">
          This browser cannot show notices. On an iPhone, add Cove to the Home Screen first.
        </p>
      )}
      <InstallCard />
    </div>
  );
}
