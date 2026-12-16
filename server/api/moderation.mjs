// Moderation helpers shared by guild routes.
import crypto from 'node:crypto';
import { run } from '../db.mjs';
import { now } from './constants.mjs';

/** Writes one moderation action. A logging failure must not undo the action. */
export async function auditLog(guildId, actorId, action, targetId = null, targetName = null, note = null) {
  try {
    await run(
      `INSERT INTO guild_audit
         (id, guild_id, actor_id, action, target_id, target_name, note, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        crypto.randomUUID(),
        guildId,
        actorId,
        action,
        targetId,
        targetName ? String(targetName).slice(0, 80) : null,
        note ? String(note).slice(0, 300) : null,
        now(),
      ],
    );
  } catch {
    /* the action already happened; a missing log row is not worth a 500 */
  }
}
