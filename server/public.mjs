import { customStatusOf } from './customStatus.mjs';

/** The URL for a stored image, or null when there is none. */
export function mediaUrl(id) {
  return id ? `/api/media/${id}` : null;
}

/**
 * The same public shape, built from the signed-in session object. That object
 * is camelCase and carries email, plan and Stripe ids; never put it on the
 * wire. This drops everything except the fields other people may see.
 */
export function publicUserFromSession(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    avatarColor: user.avatarColor,
    status: user.status,
    tag: user.tag,
    accent: user.accent ?? null,
    bio: user.bio ?? null,
    customStatus: user.customStatus ?? customStatusOf(user.custom_status_text, user.custom_status_emoji),
    avatarUrl: user.avatarUrl ?? null,
    bannerUrl: user.bannerUrl ?? null,
    backgroundUrl: user.backgroundUrl ?? null,
    isBot: Boolean(user.isBot),
    plan: ['plus', 'pro'].includes(user.plan) ? user.plan : 'free',
  };
}

/** The shape of a user that every API answer and push event sends. */
export function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarColor: row.avatar_color,
    status: row.status,
    tag: row.tag,
    accent: row.accent ?? null,
    bio: row.bio ?? null,
    customStatus: customStatusOf(row.custom_status_text, row.custom_status_emoji),
    avatarUrl: mediaUrl(row.avatar_media_id),
    bannerUrl: mediaUrl(row.banner_media_id),
    backgroundUrl: mediaUrl(row.background_media_id),
    isBot: Boolean(row.is_bot),
    plan: ['plus', 'pro'].includes(row.plan) ? row.plan : 'free',
  };
}
