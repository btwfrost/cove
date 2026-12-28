import { useState } from 'react';
import { unreadCount, useApp } from '../../../lib/store';
import type { Guild } from '../../../lib/types';
import type { FolderButtonProps, GuildIconProps, RailSlotProps } from './types';

/* -------------------------------------------------------------- rail slot */

export function RailSlot({
  slotIndex,
  visible,
  active,
  onOver,
  onLeave,
  onDrop,
}: RailSlotProps) {
  if (!visible) return null;
  return (
    <div
      data-rail-slot={slotIndex}
      aria-hidden="true"
      className="flex h-3 w-full shrink-0 items-center justify-center"
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        onOver();
      }}
      onDragLeave={onLeave}
      onDrop={onDrop}
    >
      <span
        className={`h-1 w-8 rounded-full transition-colors ${active ? 'bg-white' : 'bg-transparent'}`}
      />
    </div>
  );
}

/* ------------------------------------------------------------- guild icon */

export function GuildIcon({
  guildId,
  guilds,
  active,
  voiceChannelId,
  dropActive,
  handlers,
}: GuildIconProps) {
  const guild = guilds.get(guildId);
  const hasVoice = Boolean(
    guild && voiceChannelId && guild.channels.some((channel) => channel.id === voiceChannelId),
  );
  const unread = useApp((state) => {
    if (!guild) return 0;
    return guild.channels.reduce((total, channel) => {
      if ((channel.type !== 'text' && channel.type !== 'forum') || channel.id === state.activeChannelId) return total;
      return total + unreadCount(state, channel.id);
    }, 0);
  });
  if (!guild) return null;

  return (
    <button
      type="button"
      draggable
      title={guild.name}
      aria-label={guild.name}
      data-guild-id={guild.id}
      className={`group relative flex h-12 w-full shrink-0 items-center justify-center rounded-[16px] transition-transform ${
        dropActive ? 'scale-105 bg-white/10' : ''
      }`}
      {...handlers}
    >
      <span
        className={`absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-white transition-all duration-200 ${
          active ? 'h-10' : unread > 0 ? 'h-2 group-hover:h-5' : 'h-0 group-hover:h-5'
        }`}
      />
      <span
        data-guild-icon
        className={`flex h-12 w-12 items-center justify-center overflow-hidden text-[15px] font-semibold text-white transition-all duration-200 ${
          active ? 'rounded-[14px]' : 'rounded-[16px] group-hover:rounded-[14px]'
        } ${dropActive ? 'ring-2 ring-white/70' : ''}`}
        style={{ background: `linear-gradient(145deg, ${guild.iconColor}, ${guild.iconColor}c0)` }}
      >
        <GuildGlyph guild={guild} size={48} />
      </span>
      {hasVoice ? (
        <span className="absolute bottom-0 right-0.5 h-3 w-3 rounded-full bg-[#23a55a] ring-[3px] ring-ink-900" />
      ) : null}
    </button>
  );
}


export function GuildGlyph({ guild, size }: { guild: Guild; size: number }) {
  const [failed, setFailed] = useState(false);
  const picture = guild.iconUrl && !failed ? guild.iconUrl : null;
  const textSize = size >= 40 ? 15 : size >= 28 ? 11 : 8;
  return (
    <>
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
        <span style={{ fontSize: `${textSize}px`, lineHeight: 1 }}>
          {guild.name.slice(0, 2).toUpperCase()}
        </span>
      )}
    </>
  );
}

/* ----------------------------------------------------------- folder button */

export function FolderButton({
  folder,
  guilds,
  open,
  dropActive,
  handlers,
}: FolderButtonProps) {
  const members = folder.guildIds
    .map((id) => guilds.get(id))
    .filter((guild): guild is Guild => Boolean(guild));
  const unread = useApp((state) => {
    let total = 0;
    for (const guildId of folder.guildIds) {
      const guild = state.guilds.find((entry) => entry.id === guildId);
      if (!guild) continue;
      for (const channel of guild.channels) {
        if ((channel.type === 'text' || channel.type === 'forum') && channel.id !== state.activeChannelId) {
          total += unreadCount(state, channel.id);
        }
      }
    }
    return total;
  });
  if (members.length === 0) return null;
  const preview = members.slice(0, 4);
  return (
    <button
      type="button"
      draggable
      data-folder-trigger={folder.id}
      aria-label={`${folder.name} folder`}
      aria-expanded={open}
      title={`${folder.name} · ${members.length} ${members.length === 1 ? 'server' : 'servers'}`}
      className={`group relative flex h-12 w-full shrink-0 items-center justify-center rounded-[16px] transition-transform ${
        dropActive ? 'scale-105 bg-white/10' : ''
      }`}
      {...handlers}
    >
      <span
        className={`absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-white transition-all duration-200 ${
          open ? 'h-10' : unread > 0 ? 'h-2 group-hover:h-5' : 'h-0 group-hover:h-5'
        }`}
      />
      <span
        data-guild-icon
        className={`flex h-12 w-12 items-center justify-center rounded-[16px] transition-all duration-200 group-hover:rounded-[14px] ${
          dropActive ? 'ring-2 ring-white/70' : ''
        }`}
        style={{ backgroundColor: folder.color }}
      >
        <span className={`grid gap-[3px] ${preview.length === 1 ? 'grid-cols-1' : 'grid-cols-2'}`}>
          {preview.map((guild) => (
            <span
              key={guild.id}
              className="flex h-5 w-5 items-center justify-center overflow-hidden rounded-[6px] font-semibold text-white"
              style={{
                background: `linear-gradient(145deg, ${guild.iconColor}, ${guild.iconColor}c0)`,
              }}
            >
              <GuildGlyph guild={guild} size={20} />
            </span>
          ))}
        </span>
      </span>
    </button>
  );
}
