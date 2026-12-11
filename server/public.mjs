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
  };
}
