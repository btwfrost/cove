import { useState } from 'react';
import { Compass, Gem, HelpCircle, MessageSquare, Plus } from 'lucide-react';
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

  return (
    <nav className="flex h-full w-[68px] shrink-0 flex-col items-center gap-2 border-r border-white/[0.04] bg-ink-900 py-3">
      <button
        type="button"
        onClick={() => {
          const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true });
          window.dispatchEvent(event);
        }}
        className="group relative flex h-11 w-11 items-center justify-center rounded-2xl bg-white/[0.06] transition hover:rounded-xl hover:bg-white/[0.1]"
        title="Quick switch (Ctrl K)"
      >
        <Logo size={30} />
      </button>

      <a
        href="/support"
        className="flex h-8 w-8 items-center justify-center rounded-xl text-slate-500 transition hover:bg-ink-800 hover:text-white"
        title="Help and support"
        aria-label="Help and support"
      >
        <HelpCircle size={17} />
      </a>
      <a
        href="/settings/account"
        className="flex h-8 w-8 items-center justify-center rounded-xl text-tide-300 transition hover:bg-tide-500/10 hover:text-tide-100"
        title="Plans and account upgrade"
        aria-label="Plans and account upgrade"
      >
        <Gem size={16} />
      </a>

      <button
        type="button"
        onClick={openDms}
        className={`relative flex h-11 w-11 items-center justify-center rounded-2xl transition ${
          view === 'dms' || view === 'friends'
            ? 'rounded-xl bg-tide-500/15 text-tide-300'
            : 'bg-ink-800 text-slate-300 hover:rounded-xl hover:bg-ink-700 hover:text-white'
        }`}
        title="Direct messages"
      >
        <MessageSquare size={19} />
        {dmBadge > 0 ? (
          <span className="absolute -right-0.5 -top-0.5 min-w-[16px] rounded-full bg-tide-400 px-1 text-center text-[9px] font-bold leading-4 text-ink-900">
            {dmBadge > 9 ? '9+' : dmBadge}
          </span>
        ) : null}
      </button>

      <div className="my-1 h-px w-8 bg-ink-700" />

      <div className="flex w-full flex-1 flex-col items-center gap-2 overflow-y-auto pb-2">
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
          className="flex h-11 w-11 items-center justify-center rounded-2xl border border-dashed border-ink-600 text-tide-400 transition hover:rounded-xl hover:border-tide-500 hover:bg-tide-500/10"
          title="Create a server"
        >
          <Plus size={20} />
        </button>

        <button
          type="button"
          onClick={() => openModal({ kind: 'join-invite' })}
          className="flex h-11 w-11 items-center justify-center rounded-2xl border border-ink-700 text-slate-400 transition hover:rounded-xl hover:bg-ink-800 hover:text-white"
          title="Join with an invite"
        >
          <Compass size={19} />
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
      className="group relative flex w-full items-center justify-center"
    >
      <span
        className={`absolute left-0 w-1 rounded-r-full bg-white transition-all ${
          active ? 'h-8' : 'h-0 group-hover:h-4'
        }`}
      />
      <span
        className={`flex h-11 w-11 items-center justify-center overflow-hidden text-sm font-bold text-ink-900 transition-all ${
          active ? 'rounded-xl' : 'rounded-2xl group-hover:rounded-xl'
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
        <span className="absolute bottom-0.5 right-2 h-2 w-2 rounded-full bg-tide-400 ring-2 ring-ink-900" />
      ) : null}
    </button>
  );
}
