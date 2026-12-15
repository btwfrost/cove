import { useState } from 'react';
import { Compass, Plus } from 'lucide-react';
import { dmUnread, incomingRequests, openDms, openGuild, openModal, useApp } from '../../lib/store';
import type { Guild } from '../../lib/types';
import { Logo } from '../ui';

/* ------------------------------------------------------------------ rail */

export function GuildRail() {
  const guilds = useApp((state) => state.guilds);
  const activeGuildId = useApp((state) => state.activeGuildId);
  const voiceChannelId = useApp((state) => state.voice.channelId);
  const view = useApp((state) => state.view);
  const dmBadge = useApp((state) => dmUnread(state) + incomingRequests(state));
  const home = view === 'dms' || view === 'friends';

  return (
    <nav
      aria-label="Servers"
      className="flex h-full w-[72px] shrink-0 flex-col items-center bg-ink-900"
    >
      <div className="flex w-full shrink-0 flex-col items-center pt-2">
        <button
          type="button"
          onClick={openDms}
          className="group relative flex h-12 w-full items-center justify-center"
          title="Direct messages"
          aria-label="Direct messages"
        >
          <span
            className={`absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-white transition-all duration-200 ${
              home ? 'h-10' : 'h-0 group-hover:h-5'
            }`}
          />
          <span className="transition-transform duration-150 group-hover:scale-[1.03]">
            <Logo size={48} />
          </span>
          {dmBadge > 0 ? (
            <span className="absolute right-1 top-0 min-w-[18px] rounded-full border-[3px] border-ink-900 bg-[#f23f43] px-1 text-center text-[11px] font-bold leading-[16px] text-white">
              {dmBadge > 99 ? '99+' : dmBadge > 9 ? '9+' : dmBadge}
            </span>
          ) : null}
        </button>
      </div>

      <div className="my-2 h-0.5 w-8 shrink-0 rounded-full bg-ink-700" />

      <div className="rail-scroll flex w-full flex-1 flex-col items-center gap-2 overflow-y-auto pb-2">
        {guilds.map((guild) => (
          <GuildIcon
            key={guild.id}
            guild={guild}
            active={view === 'guild' && guild.id === activeGuildId}
            hasVoice={Boolean(
              voiceChannelId && guild.channels.some((c) => c.id === voiceChannelId),
            )}
            onClick={() => openGuild(guild.id)}
          />
        ))}

        <button
          type="button"
          onClick={() => openModal({ kind: 'create-guild' })}
          className="group relative flex h-12 w-full items-center justify-center"
          title="Create a server"
          aria-label="Create a server"
        >
          <span className="flex h-12 w-12 items-center justify-center rounded-[16px] bg-ink-800 text-[#23a55a] transition-all duration-200 group-hover:rounded-[14px] group-hover:bg-[#23a55a] group-hover:text-white">
            <Plus size={24} />
          </span>
        </button>

        <button
          type="button"
          onClick={() => openModal({ kind: 'join-invite' })}
          className="group relative flex h-12 w-full items-center justify-center"
          title="Join with an invite"
          aria-label="Join with an invite"
        >
          <span className="flex h-12 w-12 items-center justify-center rounded-[16px] bg-ink-800 text-[#23a55a] transition-all duration-200 group-hover:rounded-[14px] group-hover:bg-[#23a55a] group-hover:text-white">
            <Compass size={24} />
          </span>
        </button>
      </div>
    </nav>
  );
}

function GuildIcon({
  guild,
  active,
  hasVoice,
  onClick,
}: {
  guild: Guild;
  active: boolean;
  hasVoice: boolean;
  onClick: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const picture = guild.iconUrl && !failed ? guild.iconUrl : null;

  return (
    <button
      type="button"
      onClick={onClick}
      title={guild.name}
      className="group relative flex h-12 w-full items-center justify-center"
    >
      <span
        className={`absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-white transition-all duration-200 ${
          active ? 'h-10' : 'h-0 group-hover:h-5'
        }`}
      />
      <span
        className={`flex h-12 w-12 items-center justify-center overflow-hidden text-[15px] font-semibold text-white transition-all duration-200 ${
          active ? 'rounded-[14px]' : 'rounded-[16px] group-hover:rounded-[14px]'
        }`}
        style={{ background: `linear-gradient(145deg, ${guild.iconColor}, ${guild.iconColor}c0)` }}
      >
        {picture ? (
          <img
            src={picture}
            alt=""
            loading="lazy"
            decoding="async"
            className="h-full w-full object-cover"
            onError={() => setFailed(true)}
          />
        ) : (
          guild.name.slice(0, 2).toUpperCase()
        )}
      </span>
      {hasVoice ? (
        <span className="absolute bottom-0 right-0.5 h-3 w-3 rounded-full bg-[#23a55a] ring-[3px] ring-ink-900" />
      ) : null}
    </button>
  );
}
