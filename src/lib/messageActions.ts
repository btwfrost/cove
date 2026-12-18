import { api } from './api';
import { withOrderedMessage } from './messageOrder';
import { store, toast } from './store';
import type { Message } from './types';
import { postGif, type OutgoingFile, type ReplyTarget } from './chatCore';

export async function sendMessage(
  channelId: string,
  content: string,
  replyTo?: ReplyTarget,
  media?: OutgoingFile[] | null,
): Promise<boolean> {
  const state = store.get();
  const user = state.user;
  const files = media ?? [];
  if (!user || (!content.trim() && files.length === 0)) return false;

  const id = crypto.randomUUID();
  const optimistic: Message = {
    id,
    channelId,
    authorId: user.id,
    content: content.trim(),
    createdAt: Date.now(),
    editedAt: null,
    reactions: {},
    pending: true,
    attachments: files.map(({ url, type, name, size }) => ({ url, type, name, size })),
    mediaUrl: files[0]?.url ?? null,
    mediaType: files[0]?.type ?? null,
    mediaName: files[0]?.name ?? null,
    mediaSize: files[0]?.size ?? null,
    ...(replyTo ? { replyTo: { ...replyTo }, replyCount: 0 } : {}),
  };
  store.set((snapshot) => {
    const list = [...(snapshot.messages[channelId] ?? []), optimistic];
    return {
      messages: {
        ...snapshot.messages,
        [channelId]: replyTo
          ? list.map((m) =>
              m.id === replyTo.id ? { ...m, replyCount: (m.replyCount ?? 0) + 1 } : m,
            )
          : list,
      },
    };
  });

  try {
    const body = {
      content: content.trim(),
      id,
      ...(files.length ? { mediaIds: files.map((file) => file.id) } : {}),
      ...(replyTo ? { replyTo: replyTo.id } : {}),
    };
    const result = await api.sendMessage(
      channelId,
      body as { content: string; id: string; mediaIds?: string[] },
    );
    if (result.pending) {
      // A slash command is not a chat message. The bot's reply arrives later
      // as a normal message event, so drop the optimistic bubble now.
      store.set((snapshot) => ({
        messages: {
          ...snapshot.messages,
          [channelId]: (snapshot.messages[channelId] ?? []).filter((m) => m.id !== id),
        },
      }));
      return true;
    }
    if (result.message) replaceMessage(result.message);
    return true;
  } catch (error) {
    store.set((snapshot) => ({
      messages: {
        ...snapshot.messages,
        [channelId]: (snapshot.messages[channelId] ?? []).filter((m) => m.id !== id),
      },
    }));
    toast(error instanceof Error ? error.message : 'Message failed to send.', 'error');
    return false;
  }
}

export async function sendGif(channelId: string, gifUrl: string): Promise<boolean> {
  const user = store.get().user;
  if (!user) return false;
  const id = crypto.randomUUID();
  const optimistic: Message = {
    id,
    channelId,
    authorId: user.id,
    content: '',
    createdAt: Date.now(),
    editedAt: null,
    reactions: {},
    pending: true,
    // The chosen address shows at once; the saved copy replaces it.
    mediaUrl: gifUrl,
    mediaType: 'image',
  };
  store.set((snapshot) => ({
    messages: {
      ...snapshot.messages,
      [channelId]: [...(snapshot.messages[channelId] ?? []), optimistic],
    },
  }));
  try {
    const message = await postGif(`/channels/${channelId}/messages`, { gif: gifUrl, id });
    replaceMessage(message);
    return true;
  } catch (error) {
    store.set((snapshot) => ({
      messages: {
        ...snapshot.messages,
        [channelId]: (snapshot.messages[channelId] ?? []).filter((m) => m.id !== id),
      },
    }));
    toast(error instanceof Error ? error.message : 'Could not send that GIF.', 'error');
    return false;
  }
}

/** The parent and its replies, for the side panel. */
export async function loadReplies(messageId: string): Promise<{
  parent: Message;
  replies: Message[];
} | null> {
  try {
    const response = await fetch(`/api/messages/${messageId}/replies`, {
      credentials: 'same-origin',
    });
    if (!response.ok) return null;
    return (await response.json()) as { parent: Message; replies: Message[] };
  } catch {
    return null;
  }
}

export function replaceMessage(message: Message) {
  store.set((snapshot) => {
    const list = snapshot.messages[message.channelId];
    if (!list) return {};
    const previous = list.find((m) => m.id === message.id);
    const exists = Boolean(previous);
    // Poll updates from other voters hide their choice. Keep the poll and my
    // own vote when an edit, reaction or pin event does not carry them.
    let poll = message.poll;
    if (poll) {
      const oldVote = previous?.poll?.myVote;
      if (poll.myVote === undefined && oldVote !== undefined) {
        poll = { ...poll, myVote: oldVote };
      }
    } else if (previous?.poll) {
      poll = previous.poll;
    }
    const merged = exists
      ? { ...message, pending: false, ...(poll ? { poll } : {}) }
      : poll
        ? { ...message, poll }
        : message;
    // A retried event between machines can arrive late. Keep the list in time
    // order so the message lands where it belongs, not under newer ones.
    const next = withOrderedMessage(list, merged);
    // A new reply makes the parent say one more reply, without a reload.
    const parentId = message.replyTo?.id;
    return {
      messages: {
        ...snapshot.messages,
        [message.channelId]:
          !exists && parentId
            ? next.map((m) =>
                m.id === parentId ? { ...m, replyCount: (m.replyCount ?? 0) + 1 } : m,
              )
            : next,
      },
    };
  });
}

export async function createPoll(
  channelId: string,
  question: string,
  options: string[],
  durationHours: number,
): Promise<boolean> {
  try {
    const { message } = await api.createPoll(channelId, { question, options, durationHours });
    replaceMessage(message);
    return true;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not post that poll.', 'error');
    return false;
  }
}

export async function votePoll(messageId: string, optionIndex: number, remove = false) {
  try {
    const { message } = await api.votePoll(messageId, { optionIndex, remove });
    replaceMessage(message);
    return message;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not save that vote.', 'error');
    return null;
  }
}

export async function editMessage(messageId: string, content: string) {
  try {
    const { message } = await api.editMessage(messageId, content);
    replaceMessage(message);
    return message;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not edit the message.', 'error');
    return null;
  }
}

export async function deleteMessage(channelId: string, messageId: string) {
  removeMessage(channelId, messageId);
  try {
    await api.deleteMessage(messageId);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not delete the message.', 'error');
  }
}

export async function reactTo(messageId: string, emoji: string) {
  try {
    const { message, role, granted } = await api.react(messageId, emoji);
    replaceMessage(message);
    if (role) {
      toast(
        granted
          ? `You now have the ${role.name} role.`
          : `The ${role.name} role was removed.`,
        'success',
      );
    }
    return message;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Could not react.', 'error');
    return null;
  }
}

/** Reads the reaction roles of one channel. A missing list means none. */
export async function loadReactionRoles(channelId: string, force = false) {
  if (!force && store.get().reactionRoles[channelId]) return;
  try {
    const { roles } = await api.channelReactionRoles(channelId);
    store.set((current) => ({
      reactionRoles: { ...current.reactionRoles, [channelId]: roles },
    }));
  } catch {
    /* a role list is a hint, not the message itself */
  }
}

export function removeMessage(channelId: string, messageId: string) {
  store.set((snapshot) => ({
    messages: {
      ...snapshot.messages,
      [channelId]: (snapshot.messages[channelId] ?? []).filter((m) => m.id !== messageId),
    },
    channelMeta: { ...snapshot.channelMeta },
  }));
}
