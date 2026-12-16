import { Bot, Sparkles } from 'lucide-react';
import { useApp } from '../../lib/store';
import { Button } from '../ui';
import { LOCAL_VERSION } from './shared';

export function Developer() {
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Bot size={17} className="text-tide-300" /> Bot dashboard
        </p>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Make a bot, give it a token, and add it to a server. A bot can read and send messages
          with the same permissions as a person.
        </p>
        <Button
          type="button"
          className="mt-3"
          onClick={() => {
            window.location.href = '/bots';
          }}
        >
          Open bot dashboard
        </Button>
      </div>

      <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="text-sm font-medium text-slate-200">Bots in a server</p>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          Ask a server owner or admin to add your bot from the bot dashboard. Bots show a BOT tag,
          and people can @ mention them in channels and threads.
        </p>
      </div>
    </div>
  );
}

export function Legal() {
  const isOperator = useApp((state) => state.user?.isOperator);
  const supportEmail = useApp((state) => state.supportEmail);

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="flex items-center gap-2 text-sm font-medium text-slate-200">
          <Sparkles size={15} className="text-tide-300" /> Cove {LOCAL_VERSION}
        </p>
        <p className="mt-1 text-xs leading-relaxed text-slate-500">
          This instance is run by its operator. The code is open source under the MIT licence.
        </p>
        <div className="mt-3 flex flex-wrap gap-3 text-xs text-slate-400">
          <a href="/rules" className="hover:text-white">
            Community rules
          </a>
          <a href="/terms" className="hover:text-white">
            Terms
          </a>
          <a href="/privacy" className="hover:text-white">
            Privacy
          </a>
          <a href="/contact" className="hover:text-white">
            Contact
          </a>
          <a href="/status" className="hover:text-white">
            Status
          </a>
          {isOperator ? (
            <a href="/admin" className="text-tide-300 hover:text-tide-200">
              Operator inbox
            </a>
          ) : null}
          <a href="https://github.com/btwfrost/cove" className="hover:text-white">
            Source code
          </a>
        </div>
      </div>

      <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-4">
        <p className="text-sm font-medium text-slate-200">Where your data is</p>
        <ul className="mt-1 space-y-1 text-xs leading-relaxed text-slate-500">
          <li>Account, messages and pictures: the database chosen by this instance's operator.</li>
          <li>The app server: the host and regions shown on the status page.</li>
          <li>Pictures are served from the same place as the site, behind a random link.</li>
          <li>Voice audio is never stored; it goes browser to browser.</li>
        </ul>
        <p className="mt-2 text-xs text-slate-500">
          To export or delete everything, use the{' '}
          <a href="/contact" className="text-slate-300 hover:text-white">
            contact page
          </a>{' '}
          or write to {supportEmail}.
        </p>
      </div>

      <UpdateCard />
    </div>
  );
}

export function UpdateCard() {
  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900/50 p-3">
      <p className="text-sm font-medium text-slate-200">Cove {LOCAL_VERSION}</p>
      <p className="mt-0.5 text-xs text-slate-500">
        The page half of Cove updates as soon as the site does. The Windows shell checks on start,
        every hour, and when you choose Check for updates. It downloads a new build in the
        background and asks you to restart.
      </p>
    </div>
  );
}
