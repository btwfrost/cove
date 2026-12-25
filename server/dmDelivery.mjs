// One place for direct and group message delivery.
//
// Live sends and scheduled sends both call this helper, so group notice
// choices, mentions-only rings, silent flags and phone pushes stay identical
// between the two paths.
import { all } from './db.mjs';
import { hasSockets, sendToUser } from './hub.mjs';
import { notifyUser } from './push.mjs';
import { dmGroupViews, dmMemberIds, dmPayload, otherMember } from './dm.mjs';

/**
 * Sends a stored DM message to open tabs, and pushes to people with no open
 * tab. A muted group sends no sound and no push. Turning sound off also stops
 * the phone push, because the switch covers both alerts.
 */
export async function deliverDmMessage({
  dm,
  sender,
  author,
  message,
  pushBody,
  stopTyping = false,
}) {
  const senderName = sender.displayName || sender.display_name || sender.username;
  const body = pushBody ?? String(message.content ?? '').slice(0, 80);
  const payload = { type: 'dm:create', dmId: dm.id, message, author };
  const typingStop = stopTyping
    ? {
        type: 'dm:typing',
        dmId: dm.id,
        userId: sender.id,
        displayName: sender.displayName,
        stop: true,
      }
    : null;
  if (dm.is_group) {
    const memberIds = await dmMemberIds(dm.id);
    if (typingStop) {
      for (const memberId of memberIds) {
        if (memberId !== sender.id) sendToUser(memberId, typingStop);
      }
    }
    // Notice choices and names do not need each other, so they share one wait.
    const [prefRows, personRows] = await Promise.all([
      all('SELECT user_id, level, sound FROM dm_notify_prefs WHERE dm_id = $1', [dm.id]),
      all('SELECT id, username, display_name FROM users WHERE id = ANY($1::text[])', [
        memberIds,
      ]),
    ]);
    const prefs = new Map(prefRows.map((pref) => [pref.user_id, pref]));
    const people = new Map(personRows.map((person) => [person.id, person]));
    const lower = String(message.content ?? '').toLowerCase();
    // One shared member list, newest message and unread read for the room.
    const views = await dmGroupViews(dm, memberIds);
    for (const memberId of memberIds) {
      const view = views.get(memberId);
      const pref = prefs.get(memberId) ?? { level: 'all', sound: true };
      const person = people.get(memberId);
      const mentioned = Boolean(
        person &&
          lower &&
          (lower.includes(`@${person.username.toLowerCase()}`) ||
            lower.includes(`@${person.display_name.toLowerCase()}`)),
      );
      const muted = pref.level === 'none';
      const silent = muted || !pref.sound || (pref.level === 'mentions' && !mentioned);
      const pushWanted = !muted && pref.sound && (pref.level !== 'mentions' || mentioned);
      sendToUser(memberId, { ...payload, dm: view.dm, unread: view.unread, silent });
      if (memberId !== sender.id && pushWanted && !hasSockets(memberId)) {
        void notifyUser(memberId, {
          title: dm.name ? `${senderName} · ${dm.name}` : senderName,
          body,
          url: `/dm/${dm.id}`,
          tag: `dm-${dm.id}`,
        });
      }
    }
  } else {
    const peerId = otherMember(dm, sender.id);
    if (typingStop && peerId) sendToUser(peerId, typingStop);
    sendToUser(sender.id, payload);
    if (!peerId) return;
    if (dm.request_state === 'pending') {
      // The first message creates the request quietly. No push, no sound,
      // and no unread count until the recipient accepts it.
      const view = await dmPayload(dm, peerId);
      sendToUser(peerId, {
        ...payload,
        dm: view.dm,
        unread: 0,
        silent: true,
        request: true,
      });
      return;
    }
    sendToUser(peerId, payload);
    if (!hasSockets(peerId)) {
      void notifyUser(peerId, {
        title: senderName,
        body,
        url: `/dm/${dm.id}`,
        tag: `dm-${dm.id}`,
      });
    }
  }
}
