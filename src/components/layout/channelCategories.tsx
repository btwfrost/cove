import type { ReactNode } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Hash,
  MessagesSquare,
  Pencil,
  Plus,
  Radio,
  Trash2,
  Volume2,
} from 'lucide-react';
import { openModal } from '../../lib/store';
import { useContextMenu, longPress, type MenuEntry } from '../contextMenu';
import type { Guild } from '../../lib/types';
import {
  startChannelDrag,
  useCategoryDrop,
  useCollapsedFolders,
} from './channelState';
import { ForumChannelItem, TextChannelItem, VoiceChannelItem } from './channelItems';

function ChannelGroup({
  label,
  onAdd,
  empty,
  children,
}: {
  label: string;
  onAdd?: () => void;
  empty: string;
  children: ReactNode;
}) {
  const items = Array.isArray(children) ? children : [children];
  const hasItems = items.filter(Boolean).length > 0;
  return (
    <div className="mb-4">
      <div className="mb-0.5 flex h-7 items-center justify-between px-2">
        <span className="text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400">
          {label}
        </span>
        {onAdd ? (
          <button
            type="button"
            onClick={onAdd}
            className="rounded p-0.5 text-ink-400 transition hover:text-white"
            title={`Add a ${label.toLowerCase().slice(0, -1)}`}
          >
            <Plus size={14} />
          </button>
        ) : null}
      </div>
      {hasItems ? items : <p className="px-2 py-1 text-xs text-ink-500">{empty}</p>}
    </div>
  );
}

/** One folder: a folded header and, when open, its channels. */
function CategoryBlock({
  guildId,
  categoryId,
  name,
  closed,
  onToggle,
  canManage,
  children,
  empty,
}: {
  guildId: string;
  categoryId: string;
  name: string;
  closed: boolean;
  onToggle: () => void;
  canManage: boolean;
  children: ReactNode;
  empty: boolean;
}) {
  const menu = useContextMenu();
  const drop = useCategoryDrop(guildId, categoryId);
  const entries: MenuEntry[] = canManage
    ? [
        {
          kind: 'item',
          label: 'New text channel',
          icon: <Hash size={14} />,
          run: () =>
            openModal({ kind: 'channel-in-category', guildId, categoryId, type: 'text' }),
        },
        {
          kind: 'item',
          label: 'New forum',
          icon: <MessagesSquare size={14} />,
          run: () =>
            openModal({ kind: 'channel-in-category', guildId, categoryId, type: 'forum' }),
        },
        {
          kind: 'item',
          label: 'New voice channel',
          icon: <Volume2 size={14} />,
          run: () =>
            openModal({ kind: 'channel-in-category', guildId, categoryId, type: 'voice' }),
        },
        {
          kind: 'item',
          label: 'New stage channel',
          icon: <Radio size={14} />,
          run: () =>
            openModal({ kind: 'channel-in-category', guildId, categoryId, type: 'stage' }),
        },
        { kind: 'separator' },
        {
          kind: 'item',
          label: 'Rename category',
          icon: <Pencil size={14} />,
          run: () => openModal({ kind: 'category-name', guildId, categoryId, initial: name }),
        },
        {
          kind: 'item',
          label: 'Delete category',
          icon: <Trash2 size={14} />,
          danger: true,
          run: () => openModal({ kind: 'category-delete', guildId, categoryId, name }),
        },
      ]
    : [];

  const items = Array.isArray(children) ? children.filter(Boolean) : [children].filter(Boolean);
  return (
    <div
      {...drop.dragProps}
      className={`mb-3 rounded-[4px] transition ${drop.over ? 'bg-tide-500/10' : ''}`}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onToggle();
          }
        }}
        onContextMenu={entries.length ? (event) => menu.openEvent(event, entries) : undefined}
        {...(entries.length ? longPress((x, y) => menu.openAt(x, y, entries)) : {})}
        className={`group flex min-h-[32px] w-full cursor-pointer select-none items-center gap-0.5 rounded-[4px] px-1 py-0.5 text-[11px] font-semibold uppercase tracking-[0.02em] transition md:min-h-0 ${
          drop.over
            ? 'bg-tide-500/20 text-white ring-1 ring-tide-400/50'
            : 'text-ink-400 hover:text-[#dbdee1]'
        }`}
      >
        {closed ? (
          <ChevronRight size={12} className="shrink-0" />
        ) : (
          <ChevronDown size={12} className="shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {canManage ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              openModal({ kind: 'channel-in-category', guildId, categoryId, type: 'text' });
            }}
            title="Add a channel here"
            aria-label={`Add a channel to ${name}`}
            className="rounded p-0.5 text-ink-400 opacity-0 transition hover:bg-ink-650 hover:text-white focus:opacity-100 group-hover:opacity-100"
          >
            <Plus size={14} />
          </button>
        ) : null}
      </div>
      {closed ? null : empty ? (
        <p className="px-2 py-1 text-xs text-ink-500">No channels here yet.</p>
      ) : (
        <div className="mt-0.5 space-y-[2px]">{items}</div>
      )}
      {menu.element}
    </div>
  );
}

function draggableChannel(channel: { id: string }, content: ReactNode) {
  return (
    <div
      key={channel.id}
      draggable
      onDragStart={(event) => startChannelDrag(event, channel.id)}
      className="cursor-grab active:cursor-grabbing"
    >
      {content}
    </div>
  );
}

/** The channel list: loose channels first, then the folders in order. */
export function ChannelList({ guild, canManage }: { guild: Guild; canManage: boolean }) {
  const { closed, toggle } = useCollapsedFolders(guild.id);
  const categories = [...(guild.categories ?? [])].sort((a, b) => a.position - b.position);
  const loose = guild.channels.filter((channel) => !channel.categoryId);
  const looseText = loose.filter((channel) => channel.type === 'text');
  const looseForum = loose.filter((channel) => channel.type === 'forum');
  const looseVoice = loose.filter((channel) => channel.type === 'voice');
  const looseStage = loose.filter((channel) => channel.type === 'stage');
  const showGroups = loose.length > 0 || categories.length === 0;
  const drop = useCategoryDrop(guild.id, null);

  return (
    <div className="flex-1 overflow-y-auto px-2 pb-4 pt-2">
      {showGroups ? (
        <div
          {...drop.dragProps}
          className={`rounded-[4px] transition ${
            drop.over ? 'bg-tide-500/10 ring-1 ring-tide-400/40' : ''
          }`}
        >
          <ChannelGroup
            label="Text channels"
            onAdd={
              canManage ? () => openModal({ kind: 'create-channel', type: 'text' }) : undefined
            }
            empty="No text channels yet."
          >
            {looseText.map((channel) =>
              draggableChannel(
                channel,
                <TextChannelItem guildId={guild.id} channelId={channel.id} />,
              ),
            )}
          </ChannelGroup>

          <ChannelGroup
            label="Forums"
            onAdd={
              canManage ? () => openModal({ kind: 'create-channel', type: 'forum' }) : undefined
            }
            empty="No forums yet."
          >
            {looseForum.map((channel) =>
              draggableChannel(
                channel,
                <ForumChannelItem guildId={guild.id} channelId={channel.id} />,
              ),
            )}
          </ChannelGroup>

          <ChannelGroup
            label="Voice channels"
            onAdd={
              canManage ? () => openModal({ kind: 'create-channel', type: 'voice' }) : undefined
            }
            empty="No voice channels yet."
          >
            {looseVoice.map((channel) =>
              draggableChannel(
                channel,
                <VoiceChannelItem guildId={guild.id} channelId={channel.id} />,
              ),
            )}
          </ChannelGroup>

          <ChannelGroup
            label="Stage channels"
            onAdd={
              canManage ? () => openModal({ kind: 'create-channel', type: 'stage' }) : undefined
            }
            empty="No stage channels yet."
          >
            {looseStage.map((channel) =>
              draggableChannel(
                channel,
                <VoiceChannelItem guildId={guild.id} channelId={channel.id} />,
              ),
            )}
          </ChannelGroup>
        </div>
      ) : null}

      {categories.map((category) => {
        const order = (type: string) => (type === 'text' ? 0 : type === 'forum' ? 1 : 2);
        const inside = guild.channels
          .filter((channel) => channel.categoryId === category.id)
          .sort((a, b) => (a.type === b.type ? 0 : order(a.type) - order(b.type)));
        return (
          <CategoryBlock
            key={category.id}
            guildId={guild.id}
            categoryId={category.id}
            name={category.name}
            closed={closed.includes(category.id)}
            onToggle={() => toggle(category.id)}
            canManage={canManage}
            empty={inside.length === 0}
          >
            {inside.map((channel) =>
              draggableChannel(
                channel,
                channel.type === 'text' ? (
                  <TextChannelItem guildId={guild.id} channelId={channel.id} />
                ) : channel.type === 'forum' ? (
                  <ForumChannelItem guildId={guild.id} channelId={channel.id} />
                ) : (
                  <VoiceChannelItem guildId={guild.id} channelId={channel.id} />
                ),
              ),
            )}
          </CategoryBlock>
        );
      })}

      {canManage ? (
        <button
          type="button"
          onClick={() => openModal({ kind: 'category-name', guildId: guild.id })}
          className="mb-2 flex min-h-[32px] w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-[11px] font-semibold uppercase tracking-[0.02em] text-ink-400 transition hover:bg-ink-750/60 hover:text-white md:min-h-0"
        >
          <Plus size={13} /> Category
        </button>
      ) : null}
    </div>
  );
}
