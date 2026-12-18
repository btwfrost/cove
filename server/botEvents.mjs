// Converts browser channel events into bot gateway dispatches.
// Pure helpers, so the hub can use them without importing the gateway.

/** Returns a dispatch frame for a browser event, or null when bots ignore it. */
export function gatewayFrameFor(payload) {
  const type = payload?.type;
  if (type === 'message:create' && payload.message) {
    const message = payload.message;
    const author = payload.author ?? {};
    return {
      type: 'dispatch',
      event: 'MESSAGE_CREATE',
      data: {
        id: message.id,
        channelId: message.channelId,
        content: message.content ?? '',
        createdAt: message.createdAt,
        editedAt: message.editedAt ?? null,
        author: {
          id: author.id ?? message.authorId,
          username: author.username ?? '',
          displayName: author.displayName ?? author.username ?? '',
          isBot: Boolean(author.isBot ?? author.is_bot),
        },
        attachments: message.attachments ?? [],
        embeds: message.embeds ?? [],
        webhook: message.webhook ?? null,
        components: message.components ?? [],
        replyTo: message.replyTo?.id ?? null,
      },
    };
  }
  if (type === 'message:update' && payload.message) {
    const message = payload.message;
    return {
      type: 'dispatch',
      event: 'MESSAGE_UPDATE',
      data: {
        id: message.id,
        channelId: message.channelId,
        content: message.content ?? '',
        editedAt: message.editedAt ?? null,
        embeds: message.embeds ?? [],
        components: message.components ?? [],
      },
    };
  }
  if (type === 'message:delete') {
    return {
      type: 'dispatch',
      event: 'MESSAGE_DELETE',
      data: { id: payload.id ?? payload.messageId, channelId: payload.channelId },
    };
  }
  return null;
}

/** Frames a bot socket always receives as-is. */
export function isGatewayFrame(payload) {
  return (
    payload?.type === 'ready' ||
    payload?.type === 'ready:regions' ||
    payload?.type === 'heartbeat:ack' ||
    payload?.type === 'bot:ready' ||
    payload?.type === 'resumed' ||
    payload?.type === 'resume-failed' ||
    payload?.type === 'dispatch'
  );
}
