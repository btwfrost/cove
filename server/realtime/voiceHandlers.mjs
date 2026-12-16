// Voice and WebRTC socket events: join, leave, mute/deafen state, and relay.

import { sendToUser } from '../hub.mjs';
import { dmMemberIds, otherMember } from '../dm.mjs';
import { isBlockedEither } from '../friends.mjs';
import { forgetRemoteVoice } from '../bus.mjs';
import {
  MAX_PARTICIPANTS,
  joinRoom,
  leaveAllRooms,
  leaveRoom,
  roomMembersAll,
  updateRoomState,
} from '../rooms.mjs';
import { MESSAGE_WINDOW_MS } from './state.mjs';
import { announce, endCallIfEmpty, isDmRoom, roomContext, syncCallActive } from './roomAccess.mjs';
import { ringCallTargets } from './callRing.mjs';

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

    const access = await roomContext(roomId, userId);
    if (access?.timeout) {
      sendToUser(userId, {
        type: 'voice:error',
        message: 'You are timed out in this server.',
      });
      return;
    }
    if (!access) {
      if (isDmRoom(roomId)) {
        sendToUser(userId, { type: 'voice:error', message: 'That call is not yours to join.' });
      }
      return;
    }

    if (access.dm && !access.dm.is_group) {
      const peerId = otherMember(access.dm, userId);
      if (peerId && (await isBlockedEither(userId, peerId))) {
        sendToUser(userId, { type: 'voice:error', message: 'You cannot call this person.' });
        return;
      }
    }

    // A one to one call is two people, a group call holds every member
    // up to ten, and a channel room holds eight. People in other
    // regions sit in the same room, so they count too.
    const dmMembersList = access.dm ? await dmMemberIds(access.dm.id) : [];
    const dmCap = access.dm
      ? access.dm.is_group
        ? Math.min(10, Math.max(2, dmMembersList.length))
        : 2
      : MAX_PARTICIPANTS;
    const existing = (await roomMembersAll(roomId)).filter((id) => id !== userId).length;
    if (access.dm ? existing >= dmCap : existing >= MAX_PARTICIPANTS - 1) {
      sendToUser(userId, {
        type: 'voice:error',
        message: access.dm
          ? access.dm.is_group
            ? 'That call is full.'
            : 'That call already has two people.'
          : 'That voice room is full (8 people).',
      });
      return;
    }

    // Announce every room this user leaves before the new join. Listeners
    // then drop the old peer first and never show the user in two rooms.
    for (const oldRoomId of leaveAllRooms(userId)) {
      await announce(oldRoomId, { type: 'voice:leave', channelId: oldRoomId, userId });
      forgetRemoteVoice();
      await endCallIfEmpty(oldRoomId);
      await syncCallActive(oldRoomId);
    }

    joinRoom(roomId, userId, {
      muted: Boolean(msg.muted),
      deafened: Boolean(msg.deafened),
    });
    forgetRemoteVoice();
    const members = await roomMembersAll(roomId);
    // A second check after joining closes the race where two people
    // take the last seat at once.
    if (
      (access.dm && members.length > dmCap) ||
      (!access.dm && members.length > MAX_PARTICIPANTS)
    ) {
      leaveRoom(roomId, userId);
      forgetRemoteVoice();
      sendToUser(userId, {
        type: 'voice:error',
        message: access.dm
          ? access.dm.is_group
            ? 'That call is full.'
            : 'That call already has two people.'
          : 'That voice room is full (8 people).',
      });
      return;
    }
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

  return { join, leave, state, rtc };
}
