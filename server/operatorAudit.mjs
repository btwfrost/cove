// Private audit trail for operator safety actions. Pass a transaction client
// to write the audit row with the action itself: if the audit write fails, the
// whole action rolls back and nothing is changed without a record.
import crypto from 'node:crypto';
import { run } from './db.mjs';

export async function writeOperatorAudit(
  {
    actor,
    action,
    targetType,
    targetId = null,
    targetName = null,
    reason = null,
    detail = null,
    at = Date.now(),
  },
  client = null,
) {
  const sql = `INSERT INTO operator_audit
      (id, actor_id, actor_name, action, target_type, target_id, target_name, reason, detail, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`;
  const params = [
    crypto.randomUUID(),
    actor?.id ?? null,
    String(actor?.username ?? actor?.displayName ?? 'operator').slice(0, 80),
    String(action).slice(0, 60),
    String(targetType).slice(0, 40),
    targetId ? String(targetId).slice(0, 80) : null,
    targetName ? String(targetName).slice(0, 160) : null,
    reason ? String(reason).slice(0, 500) : null,
    detail ? String(detail).slice(0, 300) : null,
    at,
  ];
  try {
    if (client) await client.query(sql, params);
    else await run(sql, params);
  } catch (error) {
    console.error('[operator-audit] write failed:', error?.message ?? error);
    throw error;
  }
}
