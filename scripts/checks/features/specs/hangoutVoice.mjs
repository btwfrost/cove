// Feature checks for hangout voice joining and leaving over the live socket.
import assert from 'node:assert/strict';

export async function runHangoutVoiceChecks(ctx) {
  const { owner, member, ownerId, memberId, hangoutId, socketFor } = ctx;

  /* ------------------------------------------------------- hangout voice */

  const ownerSocket = await socketFor(owner);
  const memberSocket = await socketFor(member);
  try {
    const room = `hangout:${hangoutId}`;
    ownerSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: room }));
    const joinedCall = await ownerSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === room,
    );
    assert.deepEqual(joinedCall.peers, [], 'the first person is alone in the hangout call');

    memberSocket.ws.send(JSON.stringify({ type: 'voice:join', channelId: room }));
    const memberJoined = await memberSocket.next(
      (data) => data.type === 'voice:joined' && data.channelId === room,
    );
    assert.deepEqual(memberJoined.peers, [ownerId], 'the member sees the owner in the call');
    await ownerSocket.next(
      (data) => data.type === 'voice:join' && data.channelId === room && data.userId === memberId,
    );

    // The member leaves; the owner hears the room change. Audio itself is
    // browser-to-browser, so this check covers access and signalling only.
    memberSocket.ws.send(JSON.stringify({ type: 'voice:leave', channelId: room }));
    await ownerSocket.next(
      (data) => data.type === 'voice:leave' && data.channelId === room && data.userId === memberId,
    );
  } finally {
    ownerSocket.ws.close();
    memberSocket.ws.close();
  }
}
