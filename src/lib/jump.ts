/**
 * A saved message may sit in another channel. The panel asks for the channel
 * first, and the list that opens later takes this address. Keeping it in a
 * module means the order of the two clicks does not matter.
 */
let pending: { channelId: string; messageId: string } | null = null;

export function rememberJump(channelId: string, messageId: string) {
  pending = { channelId, messageId };
}

export function takeJump(channelId: string) {
  if (!pending || pending.channelId !== channelId) return null;
  const one = pending;
  pending = null;
  return one;
}
