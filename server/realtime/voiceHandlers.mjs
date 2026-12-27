// Voice and WebRTC socket events: join, leave, mute/deafen state, and relay.

import { one, run } from '../db.mjs';
import { hasSockets, sendToUser, sendToUsers } from '../hub.mjs';
import { otherMember } from '../dm.mjs';
import { take } from '../rate.mjs';
import { forgetRemoteVoice, postEveryPeer } from '../bus.mjs';
import { guildAccess } from '../perms.mjs';
import { needsScreening } from '../screening.mjs';
import {
  MAX_STAGE_SPEAKERS,
  joinRoom,
  leaveRoom,
  roomMembers,
  roomMembersAll,
  roomSnapshot,
  roomSnapshotAll,
  updateRoomState,
  voiceRooms,
} from '../rooms.mjs';
import { MESSAGE_WINDOW_MS } from './state.mjs';
import { announce, endCallIfEmpty, isDmRoom, roomContext, syncCallActive } from './roomAccess.mjs';
import {
  cancelRingOnLeave,
  markCallAnswered,
  noteDmCallJoin,
  ringCallTargets,
} from './callRing.mjs';
import { admitVoice } from './voiceAdmission.mjs';
import { updateSfuParticipant } from '../sfuAdmin.mjs';

// Run stage seat changes for one room one at a time on this machine, so two
// moderators cannot both take the last open speaker seat.
const stageQueues = new Map();
function withStageQueue(roomId, task) {
  const previous = stageQueues.get(roomId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const cleanup = run.finally(() => {
    if (stageQueues.get(roomId) === cleanup) stageQueues.delete(roomId);
  });
  stageQueues.set(roomId, cleanup);
  return run;
}

export function createVoiceHandlers({ user, userId }) {
  let joinWindowAt = Date.now();
  let joinsInWindow = 0;

  async function join(msg) {
    const roomId = String(msg.channelId ?? '');
    const now2 = Date.now();
    if (now2 - joinWindowAt >= MESSAGE_WINDOW_MS) {
      joinWindowAt = now2;
      joinsInWindow = 0;
    }
    joinsInWindow += 1;
    if (joinsInWindow > 15) {
      sendToUser(userId, { type: 'voice:error', message: 'Too many voice joins. Wait a moment.' });
      return;
    }

    // A member who has not accepted the server rules cannot join voice yet.
    const channelInfo = await one('SELECT guild_id, type FROM channels WHERE id = $1', [roomId]).catch(
      () => null,
    );
    if (channelInfo?.guild_id && (await needsScreening(channelInfo.guild_id, userId))) {
      sendToUser(userId, {
        type: 'voice:error',
        message: 'Accept the server rules before joining voice.',
      });
      return;
    }
    // The first person in an empty stage speaks. The role is picked inside
    // the admission lock below, so two quick joins cannot both be speaker.
    const isStage = channelInfo?.type === 'stage';
    let stageRole = null;
    let joinMuted = Boolean(msg.muted);

    let previousSeat;
    let installedSeat;
    let admission;
    // Capture old local seats before the admission wait. A later concurrent
    // join on this machine must not be mistaken for an old seat.
    const priorLocalSeats = roomSnapshot(true)
      .filter((entry) => entry.userId === userId && entry.channelId !== roomId)
      .map((entry) => ({ roomId: entry.channelId, maxJoinedAt: Number(entry.joinedAt) || 0 }));
    try {
      admission = await admitVoice(roomId, userId, {
        localMembers: () => roomMembers(roomId),
        isConnected: () => hasSockets(userId),
        install: ({ others }) => {
          if (isStage) {
            stageRole = others.length === 0 ? 'speaker' : 'listener';
            joinMuted = stageRole === 'listener' ? true : Boolean(msg.muted);
          }
          previousSeat = voiceRooms.get(roomId)?.get(userId);
          joinRoom(roomId, userId, {
            muted: joinMuted,
            deafened: Boolean(msg.deafened),
            stageRole,
            handRaised: false,
            handRaisedAt: null,
          });
          installedSeat = voiceRooms.get(roomId)?.get(userId);
          forgetRemoteVoice();
        },
        rollback: () => {
          const room = voiceRooms.get(roomId);
          // Do not resurrect a seat evicted while COMMIT was in flight.
          if (room?.get(userId) === installedSeat) {
            if (previousSeat) room.set(userId, previousSeat);
            else leaveRoom(roomId, userId);
          }
          forgetRemoteVoice();
        },
      });
    } catch (error) {
      console.error('[voice] admission failed', error?.message ?? 'database error');
      sendToUser(userId, { type: 'voice:error', message: 'Voice is temporarily unavailable. Try again.' });
      return;
    }
    if (admission.error) {
      const message = admission.error === 'timeout'
        ? 'You are timed out in this server.'
        : admission.error === 'peer'
          ? 'Voice is temporarily unavailable. Try again.'
          : admission.error === 'full'
            ? admission.access?.dm
              ? admission.access.dm.is_group ? 'That call is full.' : 'That call already has two people.'
              : admission.access?.stage
                ? 'That stage is full.'
                : 'That voice room is full (8 people).'
            : isDmRoom(roomId) ? 'That call is not yours to join.' : '';
      if (message) sendToUser(userId, { type: 'voice:error', message });
      return;
    }
    const { members, existing, access } = admission;
    const remoteOldSeats = admission.remoteOldSeats ?? [];
    const dmMembersList = access.memberIds ?? [];
    // A concurrent eviction may have removed the seat while COMMIT waited.
    if (!roomMembers(roomId).includes(userId) || !hasSockets(userId)) {
      if (!hasSockets(userId)) leaveRoom(roomId, userId);
      return;
    }
    // Clear only seats that existed before this join. The timestamp guard
    // keeps a concurrent newer join in the same room alive.
    const removedOldRooms = [];
    for (const old of priorLocalSeats) {
      const seat = voiceRooms.get(old.roomId)?.get(userId);
      if (!seat) continue;
      if (old.maxJoinedAt > 0 && Number(seat.joinedAt) > old.maxJoinedAt) continue;
      leaveRoom(old.roomId, userId);
      removedOldRooms.push(old.roomId);
    }
    if (remoteOldSeats.length > 0) {
      const response = await postEveryPeer(
        '/internal/evict-voice-seats',
        { seats: remoteOldSeats.map((seat) => ({ ...seat, userId })) },
        { tries: 1, timeout: 1_500 },
      ).catch(() => null);
      for (const result of response?.results ?? []) {
        if (result.ok && Array.isArray(result.removed)) removedOldRooms.push(...result.removed);
      }
      forgetRemoteVoice();
    }
    for (const oldRoomId of [...new Set(removedOldRooms)]) {
      await announce(oldRoomId, { type: 'voice:leave', channelId: oldRoomId, userId });
      await endCallIfEmpty(oldRoomId, { leftOnPurpose: true });
      await syncCallActive(oldRoomId);
    }
    if (!roomMembers(roomId).includes(userId) || !hasSockets(userId)) return;
    // Record the join before anyone else hears about it, so a quick hang-up or
    // timeout on another machine already sees the shared answer proof.
    if (access.dm) {
      await noteDmCallJoin({
        roomId,
        userId,
        joinedAt: installedSeat?.joinedAt,
        first: existing === 0,
      });
      markCallAnswered(roomId, userId);
    }
    // Seats carry the stage role and hand state, so a late joiner sees who is
    // speaking and who is in the audience. Other rooms do not need this read.
    const seatRows = isStage
      ? (await roomSnapshotAll().catch(() => []))
          .filter((entry) => entry.channelId === roomId && entry.userId !== userId)
          .map((entry) => ({
            userId: entry.userId,
            muted: Boolean(entry.muted),
            deafened: Boolean(entry.deafened),
            stageRole: entry.stageRole ?? null,
            handRaised: Boolean(entry.handRaised),
            handRaisedAt: entry.handRaisedAt ?? null,
          }))
      : [];
    sendToUser(userId, {
      type: 'voice:joined',
      channelId: roomId,
      peers: members.filter((id) => id !== userId),
      stageRole,
      seats: seatRows,
    });
    await announce(
      roomId,
      {
        type: 'voice:join',
        channelId: roomId,
        userId,
        muted: joinMuted,
        deafened: Boolean(msg.deafened),
        stageRole,
        handRaised: false,
        handRaisedAt: null,
      },
      userId,
    );

    await syncCallActive(roomId);
    if (access.dm) {
      const roomNow = await roomMembersAll(roomId);
      // A first caller rings the group. A later joiner does not ring the
      // members already in the call, and a one to one call still rings
      // the other person until they answer.
      const targets = access.dm.is_group
        ? existing === 0
          ? dmMembersList.filter((id) => id !== userId && !roomNow.includes(id))
          : []
        : [otherMember(access.dm, userId)].filter(
            (id) => id && id !== userId && !roomNow.includes(id),
          );
      await ringCallTargets({ roomId, dm: access.dm, targets, user });
    }
  }

  async function leave(msg) {
    const roomId = String(msg.channelId ?? '');
    const present = await roomMembersAll(roomId);
    if (!present.includes(userId)) return;
    const context = await roomContext(roomId, userId);
    if (context?.dm && !context.timeout) {
      await cancelRingOnLeave({ roomId, dm: context.dm, user, present });
    }
    leaveRoom(roomId, userId);
    forgetRemoteVoice();
    await announce(roomId, { type: 'voice:leave', channelId: roomId, userId });
    await endCallIfEmpty(roomId, { leftOnPurpose: true });
    await syncCallActive(roomId);
  }

  async function state(msg) {
    const roomId = String(msg.channelId ?? '');
    const context = await roomContext(roomId, userId);
    if (!context || context.timeout) return;
    if (!(await roomMembersAll(roomId)).includes(userId)) return;
    const patch = {};
    if (typeof msg.muted === 'boolean') patch.muted = msg.muted;
    if (typeof msg.deafened === 'boolean') patch.deafened = msg.deafened;
    // A stage listener cannot unmute. Only invited speakers send sound. Read
    // the local seat first, and fail closed if the only answer is a failed
    // snapshot of another machine.
    if (patch.muted === false) {
      const local = voiceRooms.get(roomId)?.get(userId);
      let role = local?.stageRole ?? null;
      if (!local) {
        const seats = await roomSnapshotAll().catch(() => null);
        if (!seats) {
          patch.muted = true;
        } else {
          const own = seats.find((entry) => entry.channelId === roomId && entry.userId === userId);
          role = own?.stageRole ?? null;
        }
      }
      if (role === 'listener') patch.muted = true;
    }
    updateRoomState(roomId, userId, patch);
    await announce(roomId, { type: 'voice:state', channelId: roomId, userId, ...patch }, userId);
  }

  // Plays a server soundboard clip for everyone in this voice room. Only
  // people in the room hear it, never the whole server.
  async function soundboard(msg) {
    const roomId = String(msg.channelId ?? '');
    const soundId = String(msg.soundId ?? '');
    if (!roomId || !soundId) return;
    const context = await roomContext(roomId, userId);
    if (!context || context.timeout) return;
    const channel = await one('SELECT id, guild_id, type FROM channels WHERE id = $1', [roomId]);
    if (!channel || (channel.type !== 'voice' && channel.type !== 'stage') || isDmRoom(roomId)) {
      sendToUser(userId, {
        type: 'voice:soundboard-error',
        message: 'The soundboard only works in server voice rooms and stages.',
      });
      return;
    }
    const members = await roomMembersAll(roomId);
    if (!members.includes(userId)) {
      sendToUser(userId, {
        type: 'voice:soundboard-error',
        message: 'Join the voice room first.',
      });
      return;
    }
    const sound = await one(
      'SELECT id, name, media_id FROM guild_sounds WHERE id = $1 AND guild_id = $2',
      [soundId, channel.guild_id],
    );
    if (!sound) {
      sendToUser(userId, {
        type: 'voice:soundboard-error',
        message: 'That sound was removed.',
      });
      return;
    }
    if (!take(`soundboard:${userId}`, 1, 1500)) return;
    void run('UPDATE guild_sounds SET uses = uses + 1 WHERE id = $1', [sound.id]).catch(
      () => undefined,
    );
    sendToUsers(members, {
      type: 'voice:soundboard',
      channelId: roomId,
      userId,
      userName: user.displayName ?? user.username ?? 'Someone',
      sound: { id: sound.id, name: sound.name, url: `/api/media/${sound.media_id}` },
    });
  }

  // Change one seat here or on the machine that holds it. Returns false when
  // a peer could not be reached or did not hold that seat, so the caller does
  // not announce a change that never happened.
  async function patchSeat(roomId, targetId, patch) {
    if (roomMembers(roomId).includes(targetId)) {
      updateRoomState(roomId, targetId, patch);
      forgetRemoteVoice();
      return true;
    }
    const response = await postEveryPeer(
      '/internal/voice-stage',
      { channelId: roomId, userId: targetId, patch },
      { tries: 1, timeout: 1_500 },
    ).catch(() => null);
    forgetRemoteVoice();
    const results = response?.results ?? [];
    if (!results.length) return true;
    let applied = false;
    for (const result of results) {
      if (!result.ok) return false;
      if (result.data?.ok === true) applied = true;
    }
    return applied;
  }

  // Stage channels: listeners raise a hand, moderators invite them to speak or
  // move them back to the audience. The first person in an empty stage speaks.
  async function stage(msg) {
    const roomId = String(msg.channelId ?? '');
    if (!roomId) return;
    return withStageQueue(roomId, () => stageNow(msg));
  }

  async function stageNow(msg) {
    const roomId = String(msg.channelId ?? '');
    const action = String(msg.action ?? '');
    if (!roomId) return;
    const channel = await one('SELECT id, guild_id, type FROM channels WHERE id = $1', [roomId]);
    if (!channel || channel.type !== 'stage') {
      sendToUser(userId, {
        type: 'voice:stage-error',
        message: 'That action only works in a stage channel.',
      });
      return;
    }
    // A seat may have changed on another machine a moment ago. Drop the short
    // peer voice cache so a quick invite sees the listener who just joined.
    forgetRemoteVoice();
    const members = await roomMembersAll(roomId);
    if (!members.includes(userId)) {
      sendToUser(userId, { type: 'voice:stage-error', message: 'Join the stage first.' });
      return;
    }
    const context = await roomContext(roomId, userId);
    if (!context || context.timeout) return;

    if (action === 'hand') {
      const local = voiceRooms.get(roomId)?.get(userId);
      let own = local;
      if (!own) {
        const seats = await roomSnapshotAll().catch(() => null);
        if (!seats) return;
        own = seats.find((entry) => entry.channelId === roomId && entry.userId === userId);
      }
      if (!own || (own.stageRole ?? 'listener') !== 'listener') return;
      const raise = msg.raise !== false;
      const handRaisedAt = raise
        ? own.handRaised && Number.isFinite(own.handRaisedAt)
          ? own.handRaisedAt
          : Date.now()
        : null;
      if (!(await patchSeat(roomId, userId, { handRaised: raise, handRaisedAt }))) return;
      await announce(roomId, {
        type: 'voice:stage',
        channelId: roomId,
        userId,
        stageRole: 'listener',
        handRaised: raise,
        handRaisedAt,
      });
      return;
    }

    if (action !== 'invite' && action !== 'audience') return;
    const access = await guildAccess(channel.guild_id, userId, 'manageChannels');
    if (!access.ok) {
      sendToUser(userId, {
        type: 'voice:stage-error',
        message: 'Only moderators can move people on stage.',
      });
      return;
    }
    const targetId = String(msg.targetId ?? '');
    if (!targetId || !members.includes(targetId)) {
      sendToUser(userId, { type: 'voice:stage-error', message: 'That person is not on stage.' });
      return;
    }
    const seats = await roomSnapshotAll().catch(() => null);
    if (!seats) {
      sendToUser(userId, { type: 'voice:stage-error', message: 'Stage seats are busy. Try again.' });
      return;
    }
    const inStage = seats.filter((entry) => entry.channelId === roomId);
    const target = inStage.find((entry) => entry.userId === targetId);
    if (!target) {
      sendToUser(userId, { type: 'voice:stage-error', message: 'That person is not on stage.' });
      return;
    }
    if (action === 'invite') {
      if ((target.stageRole ?? 'listener') === 'speaker') return;
      const speakers = inStage.filter((entry) => entry.stageRole === 'speaker').length;
      if (speakers >= MAX_STAGE_SPEAKERS) {
        sendToUser(userId, {
          type: 'voice:stage-error',
          message: `A stage can have up to ${MAX_STAGE_SPEAKERS} speakers.`,
        });
        return;
      }
      if (!(await patchSeat(roomId, targetId, { stageRole: 'speaker', handRaised: false, handRaisedAt: null }))) {
        sendToUser(userId, { type: 'voice:stage-error', message: 'That person is no longer on stage.' });
        return;
      }
      await announce(roomId, {
        type: 'voice:stage',
        channelId: roomId,
        userId: targetId,
        stageRole: 'speaker',
        handRaised: false,
        handRaisedAt: null,
      });
      void updateSfuParticipant(roomId, targetId, true);
      return;
    }
    if ((target.stageRole ?? 'listener') !== 'speaker') return;
    if (!(await patchSeat(roomId, targetId, { stageRole: 'listener', handRaised: false, handRaisedAt: null, muted: true }))) {
      sendToUser(userId, { type: 'voice:stage-error', message: 'That person is no longer on stage.' });
      return;
    }
    await announce(roomId, {
      type: 'voice:stage',
      channelId: roomId,
      userId: targetId,
      stageRole: 'listener',
      handRaised: false,
      handRaisedAt: null,
      muted: true,
    });
    void updateSfuParticipant(roomId, targetId, false);
  }

  async function rtc(msg) {
    const to = String(msg.to ?? '');
    const roomId = String(msg.channelId ?? '');
    if (!to || !msg.data || !roomId) return;
    const [mine, theirs] = await Promise.all([
      roomContext(roomId, userId),
      roomContext(roomId, to),
    ]);
    if (!mine || mine.timeout || !theirs || theirs.timeout) return;
    // Both people must actually be in this room. Access alone is not
    // enough: call setup must not reach a member who never joined.
    const members = await roomMembersAll(roomId);
    if (!members.includes(userId) || !members.includes(to)) return;
    sendToUser(to, {
      type: 'rtc',
      from: userId,
      channelId: roomId,
      data: msg.data,
    });
  }

  return { join, leave, state, soundboard, stage, rtc };
}
