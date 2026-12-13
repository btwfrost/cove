/** Whether a guild membership event can change this client's write access.
 * Role edits with no user id affect everyone. A user id affects only that
 * person. A join, kick or ban carries no role flag and costs no access read. */
export function roleEventTouchesMe(
  payload: { roleChange?: unknown; userId?: unknown },
  me: string | null | undefined,
): boolean {
  if (payload.roleChange !== true) return false;
  const affected = String(payload.userId ?? '');
  return !affected || affected === me;
}
