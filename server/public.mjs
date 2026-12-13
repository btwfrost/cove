/** The URL for a stored image, or null when there is none. */
export function mediaUrl(id) {
  return id ? `/api/media/${id}` : null;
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
    avatarUrl: mediaUrl(row.avatar_media_id),
    bannerUrl: mediaUrl(row.banner_media_id),
    backgroundUrl: mediaUrl(row.background_media_id),
    isBot: Boolean(row.is_bot),
    plan: ['plus', 'pro'].includes(row.plan) ? row.plan : 'free',
  };
}
