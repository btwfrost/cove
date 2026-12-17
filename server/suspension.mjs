// Account suspension checks, shared by sign-in, sessions and operator tools.

/** True while an account is suspended. A null end time means permanent. */
export function suspensionActive(row, at = Date.now()) {
  if (!row?.suspended_at) return false;
  if (row.suspended_until === null || row.suspended_until === undefined) return true;
  return Number(row.suspended_until) > at;
}

/** The message shown after a suspended person proves their password. */
export function suspensionMessage(row, at = Date.now()) {
  const reason = String(row?.suspension_reason ?? '').trim();
  const until = row?.suspended_until ? Number(row.suspended_until) : null;
  const when =
    until && until > at
      ? ` until ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC`
      : '';
  return `This account is suspended${when}.${reason ? ` Reason: ${reason}` : ''} Contact the operator if you think this is a mistake.`;
}
