/**
 * One first-page read per channel.
 *
 * A background read may be shared. An open click never waits for one: it
 * cancels the background read and starts its own. A second open click also
 * starts a fresh read, so a stuck request cannot hold the channel for ever.
 *
 * The active record is the only one allowed to write its answer. An older
 * answer that arrives late sees that it is no longer current and is dropped.
 */
export type LoadClaim = {
  controller: AbortController;
  promise: Promise<boolean>;
};

export class ChannelLoadGate {
  private active = new Map<string, LoadClaim>();

  start(channelId: string, open: boolean): { claim: LoadClaim; reused: boolean } {
    const current = this.active.get(channelId);
    if (current && !open) return { claim: current, reused: true };
    if (current) current.controller.abort();

    const claim: LoadClaim = {
      controller: new AbortController(),
      promise: Promise.resolve(false),
    };
    this.active.set(channelId, claim);
    return { claim, reused: false };
  }

  isCurrent(channelId: string, claim: LoadClaim): boolean {
    return this.active.get(channelId) === claim;
  }

  /** Returns true only when this claim was the current one. */
  finish(channelId: string, claim: LoadClaim): boolean {
    if (this.active.get(channelId) !== claim) return false;
    this.active.delete(channelId);
    return true;
  }

  has(channelId: string): boolean {
    return this.active.has(channelId);
  }
}
