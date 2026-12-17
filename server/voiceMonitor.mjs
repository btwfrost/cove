// Voice rooms are split between machines. A peer's room list must NOT equal
// this machine's list: each machine owns only its own seats. Instead, compare
// every machine's seats with the sockets on that same machine. A seat that has
// no local socket in two complete samples can be a ghost after a failure.
import { BUS_ON, MACHINE_ID, busStats, peerVoiceHealth } from './bus.mjs';
import { localOnlineIds } from './hub.mjs';
import { roomSnapshot } from './rooms.mjs';

const INTERVAL_MS = 60_000;
const CONFIRM_MS = 45_000;

/**
 * Compare complete per-machine snapshots without returning room or user ids.
 * A failed or ambiguous peer lookup makes the result unknown, not unhealthy.
 */
export function createVoiceDriftTracker({ confirmMs = CONFIRM_MS } = {}) {
  let suspectSince = new Map();
  return function check(local, peers, at = Date.now()) {
    if (
      !local?.machineId ||
      !Array.isArray(local.members) ||
      !Array.isArray(local.onlineIds) ||
      !peers ||
      !Number.isInteger(peers.expected) ||
      !Array.isArray(peers.snapshots) ||
      peers.snapshots.length !== peers.expected ||
      peers.snapshots.some((snapshot) => !snapshot)
    ) {
      suspectSince = new Map();
      return { state: 'unknown', staleSeats: null };
    }
    const machines = [local, ...peers.snapshots];
    if (machines.some((machine) =>
      typeof machine.machineId !== 'string' || !machine.machineId ||
      !Array.isArray(machine.members) || !Array.isArray(machine.onlineIds) ||
      !machine.onlineIds.every((id) => typeof id === 'string') ||
      !machine.members.every((entry) =>
        entry && typeof entry.channelId === 'string' && typeof entry.userId === 'string'))) {
      suspectSince = new Map();
      return { state: 'unknown', staleSeats: null };
    }
    const names = machines.map((machine) => machine.machineId);
    if (new Set(names).size !== names.length) {
      // A shared discovery address may point to the same machine twice, or
      // back to this machine. It does not prove that the rest were checked.
      suspectSince = new Map();
      return { state: 'unknown', staleSeats: null };
    }
    const next = new Map();
    for (const machine of machines) {
      const online = new Set(machine.onlineIds);
      for (const member of machine.members) {
        if (online.has(member.userId)) continue;
        // Keys remain in this closure only and never reach logs or status.
        const key = JSON.stringify([machine.machineId, member.channelId, member.userId]);
        next.set(key, suspectSince.get(key) ?? at);
      }
    }
    suspectSince = next;
    let staleSeats = 0;
    for (const firstSeen of next.values()) {
      if (at - firstSeen >= confirmMs) staleSeats += 1;
    }
    return { state: staleSeats ? 'drift' : 'clear', staleSeats };
  };
}

const track = createVoiceDriftTracker();
let last = { state: BUS_ON ? 'unknown' : 'off', staleSeats: null, checkedAt: null };
let running = null;
let warned = false;
let started = false;

/** One bounded private probe. Reuses a running probe if monitors overlap. */
export function checkVoiceDrift() {
  if (!BUS_ON) return Promise.resolve(last);
  if (running) return running;
  running = (async () => {
    const peers = await peerVoiceHealth();
    const local = { machineId: MACHINE_ID, members: roomSnapshot(), onlineIds: localOnlineIds() };
    const result = track(local, peers);
    last = { ...result, checkedAt: Date.now() };
    if (result.state === 'drift' && !warned) {
      // This warning contains counts only. Never log room, user or peer ids.
      console.warn(`[voice] ${result.staleSeats} seat(s) have no local socket in two checks`);
      warned = true;
    } else if (result.state === 'clear') {
      warned = false;
    }
    return last;
  })().catch(() => {
    last = { state: 'unknown', staleSeats: null, checkedAt: Date.now() };
    return last;
  }).finally(() => {
    running = null;
  });
  return running;
}

/** Counters are local to this process and reset when it restarts. */
export function voiceHealth() {
  const bus = busStats();
  return {
    localSeats: roomSnapshot().length,
    evictions: bus.voiceEvictions,
    peerErrors: bus.peerFailures,
    duplicateEvents: bus.duplicateEvents,
    drift: last,
  };
}

/** Run without waiting for the public status page to be visited. */
export function startVoiceMonitor() {
  if (!BUS_ON || started) return;
  started = true;
  const first = setTimeout(() => void checkVoiceDrift(), 10_000);
  const timer = setInterval(() => void checkVoiceDrift(), INTERVAL_MS);
  first.unref?.();
  timer.unref?.();
}
