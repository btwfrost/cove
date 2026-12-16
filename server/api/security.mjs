// Second-factor verification helpers.
import { tx } from '../db.mjs';
import { takeRecovery, verifyTotp } from '../totp.mjs';

/** A TOTP code, or a single-use recovery code (which is then removed). */
export async function acceptSecondFactor(row, code) {
  if (verifyTotp(row.totp_secret, code)) return true;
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
