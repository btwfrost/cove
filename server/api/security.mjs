// Second-factor verification helpers.
import { run, tx } from '../db.mjs';
import { takeRecovery, verifyTotpStep } from '../totp.mjs';

/** A TOTP code, or a single-use recovery code (which is then removed). */
export async function acceptSecondFactor(row, code) {
  const step = row?.totp_secret ? verifyTotpStep(row.totp_secret, code) : null;
  if (step !== null) {
    if (!row?.id) return false;
    // Claim this time step atomically so two requests cannot replay one code.
    const accepted = await run(
      `UPDATE users SET totp_last_step = $1
        WHERE id = $2 AND (totp_last_step IS NULL OR totp_last_step < $1)`,
      [step, row.id],
    );
    return accepted === 1;
  }
  if (!row?.id || !row.recovery_codes) return false;
  // Lock the row while a recovery code is consumed, so two requests racing
  // with the same code cannot both pass it as single-use.
  return tx(async (client) => {
    const current = await client.query(
      'SELECT recovery_codes FROM users WHERE id = $1 FOR UPDATE',
      [row.id],
    );
    const used = takeRecovery(current.rows[0]?.recovery_codes, code);
    if (!used.ok) return false;
    await client.query('UPDATE users SET recovery_codes = $1 WHERE id = $2', [
      used.rest,
      row.id,
    ]);
    return true;
  });
}
