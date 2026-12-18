// Channel message events: create, update, pin and delete.
import { api } from '../../api';
import { replaceMessage, removeMessage } from '../../chat';
import { short, showNotice } from '../../notify';
import { playSound } from '../../sounds';
import { noticeMuted, setActiveChannel, store } from '../../store';
import type { Message, User } from '../../types';

export function handleMessageCreate(payload: Record<string, unknown>) {
  const message = payload.message as Message;
  const author = payload.author as User | undefined;
  const state = store.get();
  if (message?.channelId) {
    window.dispatchEvent(
      new CustomEvent('cove:forum-change', { detail: { channelId: message.channelId } }),
    );
  }
  const list = state.messages[message.channelId];
  const channelMeta = {
    ...state.channelMeta,
    [message.channelId]: Math.max(state.channelMeta[message.channelId] ?? 0, message.createdAt),
  };
  if (list?.some((m) => m.id === message.id)) {
    replaceMessage(message);
    store.set({ channelMeta });
    return;
  }
  // Notify for a channel that was never opened too. The message list is
  // loaded later, but the mention and its sound must not wait for that.
  if (author && author.id !== state.user?.id && !message.forwardedFrom) {
    const handle = state.user?.username.toLowerCase() ?? '';
    const mentioned = handle ? message.content.toLowerCase().includes(`@${handle}`) : false;
    const watching = !document.hidden && state.activeChannelId === message.channelId;
    // A mention in a thread needs a notice even when the channel is open:
    // the thread panel may be closed over that same channel.
    const inThread = Boolean(message.replyTo);
    const place = state.guilds
      .map((guild) => ({ guild, channel: guild.channels.find((one) => one.id === message.channelId) }))
      .find((entry) => entry.channel);
    // A person who set this server or channel to "none" hears and sees
    // nothing here. The unread count still works.
    const silenced = place ? noticeMuted(place.guild.id, message.channelId) : false;
    if (!silenced) {
      if (mentioned) playSound('mention');
      else if (!watching) playSound('message');
    }
    if (!silenced && mentioned && (!watching || inThread)) {
      if (place?.channel) {
        showNotice(
          inThread ? `#${place.channel.name} thread` : `#${place.channel.name}`,
          `${author.displayName}: ${short(message.content)}`,
          () => {
            setActiveChannel(place.guild.id, message.channelId);
            if (message.replyTo) {
              // The thread is local to the chat pane, so ask it to open after
              // the channel has rendered. Without this a thread mention
              // lands in the main channel and the reply is easy to miss.
              window.setTimeout(() => {
                window.dispatchEvent(
                  new CustomEvent('cove:open-thread', {
                    detail: { channelId: message.channelId, messageId: message.replyTo?.id },
                  }),
                );
              }, 150);
            }
          },
        );
      }
    }
  }
  if (!list) {
    store.set({ channelMeta });
    return;
  }
  replaceMessage(message);
  store.set((snapshot) => ({
    channelMeta,
    typing: {
      ...snapshot.typing,
      [message.channelId]: (snapshot.typing[message.channelId] ?? []).filter(
        (entry) => entry.userId !== message.authorId,
      ),
    },
  }));
  if (author && state.activeChannelId === message.channelId) {
    const read = store.get().readState[message.channelId] ?? 0;
    const own = state.user?.id === message.authorId;
    if (read < message.createdAt && (own || document.hasFocus())) {
      store.set((snapshot) => ({
        readState: { ...snapshot.readState, [message.channelId]: message.createdAt },
      }));
      void api.markRead(message.channelId, message.createdAt).catch(() => undefined);
    }
  }
}

export function handleMessageUpdate(payload: Record<string, unknown>) {
  const message = payload.message as Message;
  replaceMessage(message);
  if (message?.channelId) {
    window.dispatchEvent(
      new CustomEvent('cove:forum-change', { detail: { channelId: message.channelId } }),
    );
  }
}

export function handleMessagePin(payload: Record<string, unknown>) {
  const channelId = String(payload.channelId);
  const messageId = String(payload.messageId);
  const pinned = Boolean(payload.pinned);
  store.set((state) => {
    const list = state.messages[channelId];
    if (!list) return {};
    return {
      messages: {
        ...state.messages,
        [channelId]: list.map((message) =>
          message.id === messageId ? { ...message, pinned } : message,
        ),
      },
    };
  });
  window.dispatchEvent(new CustomEvent('cove:pins-changed', { detail: { channelId } }));
}

export function handleMessageDelete(payload: Record<string, unknown>) {
  const channelId = String(payload.channelId);
  removeMessage(channelId, String(payload.messageId));
  window.dispatchEvent(new CustomEvent('cove:pins-changed', { detail: { channelId } }));
  window.dispatchEvent(new CustomEvent('cove:forum-change', { detail: { channelId } }));
  if (payload.latestAt !== undefined) {
    const latestAt = Number(payload.latestAt) || 0;
    // The fallback count reads this time, so a closed channel stops
    // showing an unread mark for a message that no longer exists.
    store.set((state) => ({
      channelMeta: { ...state.channelMeta, [channelId]: latestAt },
    }));
  }
}
