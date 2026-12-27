// Checks the previous calendar month's Fly.io usage and fails at or above the
// monthly limit. Run on the 1st of each month by .github/workflows/fly-usage.yml.
//
// Required:
//   FLY_API_TOKEN          a Fly API token that can read the organisation usage
// Optional:
//   FLY_ORG                defaults to personal
//   FLY_MONTHLY_LIMIT_USD  defaults to 10 (keep it equal to the Fly spend alert)
//   FLY_USAGE_MONTH        YYYY-MM; defaults to the previous month (UTC)
//   FLYCTL_PATH            defaults to flyctl
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

function monthRange(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error(`Bad month "${month}"; use YYYY-MM.`);
  const [year, monthNumber] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(lastDay).padStart(2, '0')}` };
}

function previousMonth(now = new Date()) {
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

const formatUsd = (cents) => `$${(cents / 100).toFixed(2)}`;

const limitUsd = Number(process.env.FLY_MONTHLY_LIMIT_USD ?? 10);
if (!Number.isFinite(limitUsd) || limitUsd <= 0) {
  console.error('FLY_MONTHLY_LIMIT_USD must be a positive number.');
  process.exit(2);
}
const org = String(process.env.FLY_ORG ?? 'personal').trim();
const month = String(process.env.FLY_USAGE_MONTH ?? '').trim() || previousMonth();
const today = new Date().toISOString().slice(0, 10);
const currentMonth = today.slice(0, 7);
if (/^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month > currentMonth) {
  console.error(`Month ${month} is in the future; use ${currentMonth} or an earlier month.`);
  process.exit(2);
}
let range;
try {
  range = monthRange(month);
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
let periodLabel = month;
if (month === currentMonth) {
  range.to = today;
  periodLabel = `${month} month to date`;
}
const flyctl = String(process.env.FLYCTL_PATH ?? 'flyctl').trim();

function readUsage(by) {
  let raw;
  try {
    raw = execFileSync(
      flyctl,
      ['billing', 'usage', '-o', org, '--from', range.from, '--to', range.to, '--by', by, '--json'],
      { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    const detail = error.stderr?.toString().trim() || error.message;
    console.error(`flyctl billing usage (${by}) failed: ${detail.slice(0, 400)}`);
    if (/unauthor|forbidden|permission|token|401|403/i.test(detail)) {
      console.error('The token needs permission to read organisation usage (an org admin token, or FLY_USAGE_TOKEN).');
    }
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    console.error(`flyctl billing usage (${by}) returned invalid JSON.`);
    return null;
  }
}

function rowsFrom(body, key) {
  const rows = (body.usage ?? []).map((entry) => {
    const products = entry.products ?? [];
    const cents = Number(
      entry.usage_cents ?? products.reduce((sum, product) => sum + Number(product.usage_cents || 0), 0),
    );
    return {
      name: String(entry[key] ?? entry.app ?? entry.service ?? entry.sprite ?? 'other'),
      cents,
    };
  });
  rows.sort((a, b) => b.cents - a.cents);
  return rows;
}

// The service view gives the true total before credits, including services
// outside "apps" (for example Sprites or a Managed Postgres cluster). The app
// breakdown is extra detail and must not hide the total if it fails.
const serviceBody = readUsage('service');
if (!serviceBody) process.exit(2);
const serviceRows = rowsFrom(serviceBody, 'service');
const totalCents = Number.isFinite(Number(serviceBody.usage_cents))
  ? Number(serviceBody.usage_cents)
  : serviceRows.reduce((sum, row) => sum + row.cents, 0);
const appBody = readUsage('app');
const appRows = appBody ? rowsFrom(appBody, 'app') : [];
const limitCents = Math.round(limitUsd * 100);
const over = totalCents >= limitCents;

console.log(
  `Fly usage for ${periodLabel} (${range.from} to ${range.to}, before credits, all services, org ${org}): ` +
    `${formatUsd(totalCents)} of ${formatUsd(limitCents)} monthly limit.`,
);
for (const row of serviceRows) console.log(`  service ${row.name}: ${formatUsd(row.cents)}`);
if (appRows.length) for (const row of appRows) console.log(`  app ${row.name}: ${formatUsd(row.cents)}`);
if (!appRows.length) console.log('  (the app breakdown is not available in this run)');

const summary = [
  `### Fly usage for ${periodLabel}`,
  '',
  `**${formatUsd(totalCents)}** before credits across all services. The monthly limit is ${formatUsd(limitCents)} (the Fly spend alert is set to the same amount).`,
  '',
  '| Service | Usage before credits |',
  '| --- | ---: |',
  ...serviceRows.map((row) => `| ${row.name} | ${formatUsd(row.cents)} |`),
  ...(appRows.length
    ? [
        '',
        '| App | Usage before credits |',
        '| --- | ---: |',
        ...appRows.map((row) => `| ${row.name} | ${formatUsd(row.cents)} |`),
      ]
    : []),
  '',
  over
    ? 'Usage is at or above the monthly limit. Review the apps and Machines before the next month.'
    : 'Usage is below the monthly limit.',
  '',
].join('\n');
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);

if (over) {
  console.error(`Fly usage for ${periodLabel} is at or above the ${formatUsd(limitCents)} monthly limit.`);
  process.exit(1);
}
