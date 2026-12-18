import { useEffect, useState } from 'react';
import { Hash, Volume2, Radio } from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../lib/store';
import type { GuildWelcome } from '../lib/types';
import { Button } from './ui';

function dismissKey(guildId: string, userId: string) {
  return `cove.welcome.${guildId}.${userId}`;
}

const CHANNEL_ICON = {
  text: Hash,
  forum: Hash,
  voice: Volume2,
  stage: Radio,
};

/**
 * The server welcome screen. It opens for members of a server that turned it
 * on, until they pick "Continue to server". Channel links open that channel.
 */
export function WelcomeScreen() {
  const guild = useApp(
    (state) => state.guilds.find((entry) => entry.id === state.activeGuildId) ?? null,
  );
  const view = useApp((state) => state.view);
  const userId = useApp((state) => state.user?.id ?? null);
  const guildId = guild?.id ?? null;
  const [data, setData] = useState<GuildWelcome | null>(null);
  const [dismissed, setDismissed] = useState(true);

  useEffect(() => {
    if (!guildId || !userId) {
      setDismissed(true);
      setData(null);
      return;
    }
    let stored = false;
    try {
      stored = window.localStorage.getItem(dismissKey(guildId, userId)) === '1';
    } catch {
      stored = false;
    }
    setDismissed(stored);
  }, [guildId, userId]);

  useEffect(() => {
    if (!guildId || !userId) return;
    let alive = true;
    const load = () => {
      void api
        .guildWelcome(guildId)
        .then((next) => {
          if (alive) setData(next);
        })
        .catch(() => {
          if (alive) setData(null);
        });
    };
    load();
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ guildId?: string }>).detail;
      if (!detail?.guildId || detail.guildId === guildId) load();
    };
    window.addEventListener('cove:welcome-changed', onChange);
    return () => {
      alive = false;
      window.removeEventListener('cove:welcome-changed', onChange);
    };
  }, [guildId, userId]);

  if (view !== 'guild' || !guild || !userId || !data?.enabled || dismissed) return null;

  function close() {
    if (!guildId || !userId) return;
    try {
      window.localStorage.setItem(dismissKey(guildId, userId), '1');
    } catch {
      /* ignore a full or blocked store */
    }
    setDismissed(true);
  }

  return (
    <div className="fixed inset-0 z-[45] flex items-center justify-center overflow-y-auto bg-black/65 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Welcome screen for ${guild.name}`}
        className="max-h-[88vh] w-full max-w-lg overflow-y-auto rounded-xl border border-ink-700 bg-ink-800 p-5 shadow-panel"
      >
        <p className="text-[11px] font-semibold uppercase tracking-[0.02em] text-tide-300">
          Welcome
        </p>
        <h2 className="mt-1 text-xl font-semibold text-white">
          Welcome to {guild.name}
        </h2>
        {data.description ? (
          <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-slate-300">
            {data.description}
          </p>
        ) : null}
        {data.channels.length > 0 ? (
          <div className="mt-4 space-y-2">
            <p className="text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
              Start here
            </p>
            {data.channels.map((channel) => {
              const Icon = CHANNEL_ICON[channel.type] ?? Hash;
              return (
                <a
                  key={channel.id}
                  href={`/g/${guild.id}/${channel.id}`}
                  onClick={close}
                  className="flex items-start gap-2.5 rounded-lg border border-ink-700 bg-ink-900/50 px-3 py-2.5 transition hover:border-tide-400/50 hover:bg-ink-750"
                >
                  <Icon size={16} className="mt-0.5 shrink-0 text-ink-400" />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold text-white">
                      {channel.name}
                    </span>
                    {channel.description ? (
                      <span className="mt-0.5 block text-xs leading-relaxed text-slate-400">
                        {channel.description}
                      </span>
                    ) : null}
                  </span>
                </a>
              );
            })}
          </div>
        ) : null}
        <div className="mt-5 flex justify-end">
          <Button type="button" onClick={close}>
            Continue to server
          </Button>
        </div>
      </div>
    </div>
  );
}
