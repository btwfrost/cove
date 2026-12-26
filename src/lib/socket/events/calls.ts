// Direct message call, missed-call and group invite events.
import { showNotice } from '../../notify';
import { playSound, soundsEnabled } from '../../sounds';
import {
  bumpInvites,
  bumpMissedCalls,
  dismissDmCall,
  setActiveDm,
  store,
  toast,
} from '../../store';
import type { User } from '../../types';
import { api } from '../../api';
import { joinVoice, leaveVoice } from '../../voice';

export function handleDmCall(payload: Record<string, unknown>) {
  const dmId = String(payload.dmId ?? '');
  const from = payload.from as User | undefined;
  if (!dmId || !from?.id) return;
  const state = store.get();
  if (state.voice.channelId === `dm:${dmId}` || state.user?.id === from.id) return;
  // Group calls respect Do Not Disturb. A direct call always rings the one
  // person it is for, even when their status is Do Not Disturb.
  const entry = state.dms.find((item) => item.dm.id === dmId);
  const group = payload.group === true || entry?.dm.isGroup === true;
  if (group && state.user?.status === 'dnd') return;
  const at = Number(payload.at) || Date.now();
  const existing = state.dmCalls[dmId];
  if (existing && existing.at >= at) return;
  store.set((snapshot) => ({
    dmCalls: {
      ...snapshot.dmCalls,
      [dmId]: {
        userId: from.id,
        displayName: from.displayName,
        avatarUrl: from.avatarUrl ?? null,
        avatarColor: from.avatarColor,
        at,
      },
    },
  }));
  if (state.activeDmId !== dmId) {
    toast(`${from.displayName} is calling.`, 'info');
  }
  // A call must reach the person even when the Cove window is in front.
  // The Windows popup has Accept and Decline buttons that run these actions.
  const accept = () => {
    setActiveDm(dmId);
    void joinVoice(`dm:${dmId}`);
  };
  const decline = () => {
    dismissDmCall(dmId);
    bumpMissedCalls();
    void api.declineCall(dmId).catch(() => undefined);
  };
  showNotice('Incoming call', `${from.displayName} is calling you`, accept, {
    force: true,
    kind: 'call',
    tag: `call:${dmId}`,
    ring: soundsEnabled(),
    onAccept: accept,
    onDecline: decline,
  });
  playSound('mention');
}

export function handleDmMissed(payload: Record<string, unknown>) {
  const missed = payload.missed as { caller?: { displayName?: string } } | undefined;
  const group = payload.group !== false;
  bumpMissedCalls();
  if (store.get().user?.status !== 'dnd' && missed?.caller?.displayName) {
    toast(
      group
        ? `Missed group call from ${missed.caller.displayName}.`
        : `Missed call from ${missed.caller.displayName}.`,
      'info',
    );
  }
}

export function handleDmCallActive(payload: Record<string, unknown>) {
  const dmId = String(payload.dmId ?? '');
  if (!dmId) return;
  const active = Boolean(payload.active) && Number(payload.count) > 0;
  const count = Number(payload.count) || 1;
  store.set((snapshot) => {
    const next = { ...snapshot.dmActiveCalls };
    if (active) next[dmId] = { count, at: Date.now() };
    else delete next[dmId];
    return { dmActiveCalls: next };
  });
}

export function handleDmInvite(payload: Record<string, unknown>) {
  bumpInvites();
  const invite = payload.invite as { inviter?: { displayName?: string }; groupName?: string | null } | undefined;
  const who = invite?.inviter?.displayName ?? 'Someone';
  toast(
    invite?.groupName
      ? `${who} invited you to ${invite.groupName}.`
      : `${who} invited you to a group.`,
    'info',
  );
}

export function handleDmCallEnd(payload: Record<string, unknown>) {
  const dmId = String(payload.dmId ?? '');
  if (!dmId) return;
  const state = store.get();
  if (payload.timeout === true && state.voice.dialingDmId === dmId) {
    const entry = state.dms.find((item) => item.dm.id === dmId);
    const name = entry?.dm.peer?.displayName ?? 'They';
    toast(`${name} did not answer.`, 'info');
  }
  dismissDmCall(dmId);
  store.set((snapshot) => {
    if (!snapshot.dmActiveCalls[dmId]) return {};
    const next = { ...snapshot.dmActiveCalls };
    delete next[dmId];
    return { dmActiveCalls: next };
  });
  // The caller was waiting alone in the room. An ignore or a timeout ends
  // the call, so leave it instead of showing a timer with no one there.
  if (store.get().voice.channelId === `dm:${dmId}`) leaveVoice();
}
