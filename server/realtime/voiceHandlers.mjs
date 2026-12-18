// Voice and WebRTC socket events: join, leave, mute/deafen state, and relay.

import { one, run } from '../db.mjs';
import { hasSockets, sendToUser, sendToUsers } from '../hub.mjs';
import { otherMember } from '../dm.mjs';
import { take } from '../rate.mjs';
import { forgetRemoteVoice, postEveryPeer } from '../bus.mjs';
import {
  joinRoom,
  leaveRoom,
  roomMembers,
  roomMembersAll,
  roomSnapshot,
  updateRoomState,
  voiceRooms,
} from '../rooms.mjs';
import { MESSAGE_WINDOW_MS } from './state.mjs';
import { announce, endCallIfEmpty, isDmRoom, roomContext, syncCallActive } from './roomAccess.mjs';
import { ringCallTargets } from './callRing.mjs';
import { admitVoice } from './voiceAdmission.mjs';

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
        install: () => {
          previousSeat = voiceRooms.get(roomId)?.get(userId);
          joinRoom(roomId, userId, {
            muted: Boolean(msg.muted),
            deafened: Boolean(msg.deafened),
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
      await endCallIfEmpty(oldRoomId);
      await syncCallActive(oldRoomId);
    }
    if (!roomMembers(roomId).includes(userId) || !hasSockets(userId)) return;
    sendToUser(userId, {
      type: 'voice:joined',
      channelId: roomId,
      peers: members.filter((id) => id !== userId),
    });
    await announce(
      roomId,
      {
        type: 'voice:join',
        channelId: roomId,
        userId,
        muted: Boolean(msg.muted),
        deafened: Boolean(msg.deafened),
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
    if (!(await roomMembersAll(roomId)).includes(userId)) return;
    leaveRoom(roomId, userId);
    forgetRemoteVoice();
    await announce(roomId, { type: 'voice:leave', channelId: roomId, userId });
    await endCallIfEmpty(roomId);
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
    if (!channel || channel.type !== 'voice' || isDmRoom(roomId)) {
      sendToUser(userId, {
        type: 'voice:soundboard-error',
        message: 'The soundboard only works in server voice rooms.',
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

  return { join, leave, state, soundboard, rtc };
}
