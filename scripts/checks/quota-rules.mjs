// Small pure rules so the quota alert can be tested without the Neon API.
export const FREE_QUOTA_CU_HOURS = 100;

export function quotaPercent(computeSeconds, quotaCuHours = FREE_QUOTA_CU_HOURS) {
  const seconds = Number(computeSeconds);
  const quota = Number(quotaCuHours);
  if (!Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(quota) || quota <= 0) {
    throw new Error('compute seconds and quota must be positive numbers');
  }
  return Math.min(100, (seconds / (quota * 3600)) * 100);
}

export function quotaState(percent, warnAt = 75, criticalAt = 90) {
  if (percent >= criticalAt) return 'critical';
  if (percent >= warnAt) return 'warn';
  return 'ok';
}
