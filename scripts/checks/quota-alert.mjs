// Checks the Neon project's compute use and alerts before the free quota runs
// out. Run daily by .github/workflows/quota.yml.
//
// Required:
//   NEON_API_KEY        a Neon API key
// Optional:
//   NEON_PROJECT_ID     defaults to the Cove project
//   NEON_QUOTA_CU_HOURS defaults to 100 (the Free plan allowance)
//   QUOTA_ALERT_PERCENT defaults to 75
//   QUOTA_ALERT_WEBHOOK a Slack/Discord-compatible webhook
//   GITHUB_TOKEN and GITHUB_REPOSITORY open or update an issue when no webhook
import { quotaPercent, quotaState } from './quota-rules.mjs';

const key = String(process.env.NEON_API_KEY ?? '').trim();
const projectId = String(process.env.NEON_PROJECT_ID ?? 'misty-art-10077132').trim();
const quotaCuHours = Number(process.env.NEON_QUOTA_CU_HOURS ?? 100);
const warnAt = Number(process.env.QUOTA_ALERT_PERCENT ?? 75);
const webhook = String(process.env.QUOTA_ALERT_WEBHOOK ?? '').trim();

if (!key) {
  console.error('NEON_API_KEY is not set. Add it as a repository secret for the quota alert.');
  process.exit(2);
}

const response = await fetch(`https://console.neon.tech/api/v2/projects/${encodeURIComponent(projectId)}`, {
  headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
});
if (!response.ok) {
  console.error(`Neon API returned ${response.status}.`);
  process.exit(2);
}
const body = await response.json();
const project = body?.project ?? body;
const seconds = Number(project?.compute_time_seconds);
const percent = quotaPercent(seconds, quotaCuHours);
const state = quotaState(percent, warnAt, 90);
const remaining = Math.max(0, quotaCuHours - seconds / 3600);
const periodEnd = project?.consumption_period_end ?? null;

console.log(
  `Neon compute: ${(seconds / 3600).toFixed(1)} / ${quotaCuHours} CU-hours ` +
    `(${percent.toFixed(1)}%), ${state}, ${remaining.toFixed(1)} CU-hours left` +
    (periodEnd ? `; period ends ${periodEnd}` : ''),
);

if (percent < warnAt) process.exit(0);

const title = 'Neon quota is low';
const text =
  `${percent.toFixed(1)}% of the ${quotaCuHours} CU-hour Neon quota is used. ` +
  `${remaining.toFixed(1)} CU-hours remain` +
  (periodEnd ? ` until ${periodEnd}.` : '.') +
  ' Upgrade the Neon organization or reduce use before the compute pauses.';

if (webhook) {
  const res = await fetch(webhook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, content: text }),
  });
  if (!res.ok) {
    console.error(`Alert webhook returned ${res.status}.`);
    process.exit(2);
  }
  console.log('Alert webhook sent.');
  process.exit(0);
}

const token = String(process.env.GITHUB_TOKEN ?? '').trim();
const repo = String(process.env.GITHUB_REPOSITORY ?? '').trim();
if (!token || !repo) {
  console.error('No alert webhook or GitHub token. Set QUOTA_ALERT_WEBHOOK or run in GitHub Actions.');
  process.exit(2);
}

const headers = {
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'content-type': 'application/json',
};
const open = await fetch(`https://api.github.com/repos/${repo}/issues?state=open&per_page=50`, { headers });
const issues = open.ok ? await open.json() : [];
const existing = Array.isArray(issues) ? issues.find((issue) => issue.title === title) : null;
const issueBody = `${text}\n\nThis alert is raised when use reaches the threshold. The check runs once a day.`;
if (existing) {
  await fetch(`https://api.github.com/repos/${repo}/issues/${existing.number}/comments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body: issueBody }),
  });
  console.log(`Updated issue #${existing.number}.`);
} else {
  const created = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title, body: issueBody }),
  });
  if (!created.ok) {
    console.error(`GitHub issue returned ${created.status}.`);
    process.exit(2);
  }
  console.log('Opened a quota issue.');
}
