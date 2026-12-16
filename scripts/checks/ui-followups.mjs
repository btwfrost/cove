// The UI follow-up flow for roles, the Inbox, composers, auth, reset, group DMs,
// scroll refresh, appearance and server folders.
//
// Shared helpers live in ./ui; each step lives in ./ui/specs and shares one
// browser session through ctx. Run every step with `npm run check:ui`, or run
// one step and its prerequisites with `npm run check:ui -- <id>` (for example
// `npm run check:ui -- composer` or `npm run check:ui -- reset`).
//
// When UI_BASE (or CALL_BASE) is set, the run uses that running server. When it
// is not set, the run starts its own throwaway database and server on a free
// port, so local runs do not need a server restart for the sign-up limit.
import fs from 'node:fs';
import { chromium } from 'playwright';
import {
  BASE,
  cleanup,
  getStats,
  setBase,
  recordFailure,
  captureFailure,
} from './ui/harness.mjs';
import { resolveSteps } from './ui/registry.mjs';
import { startSelfContainedServer } from './ui/selfContained.mjs';

const args = process.argv.slice(2);
if (args.includes('--list') || args.includes('-l')) {
  console.log(resolveSteps().map((step) => step.id).join('\n'));
  process.exit(0);
}
const requested = args.filter((arg) => !arg.startsWith('-'));
let steps;
try {
  steps = resolveSteps(requested);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const ctx = { browser: null, attachmentFile: null, extraAccounts: [] };
let serverHandle = null;
let browser = null;
let fatal = false;

try {
  const externalBase = process.env.UI_BASE || process.env.CALL_BASE;
  if (externalBase) {
    setBase(externalBase);
    const operatorUsername = String(process.env.UI_OPERATOR_USERNAME ?? '').trim();
    const operatorPassword = String(process.env.UI_OPERATOR_PASSWORD ?? '');
    if (operatorUsername && operatorPassword) {
      ctx.operator = { username: operatorUsername, password: operatorPassword };
    }
    console.log(`UI target ${BASE}`);
  } else {
    serverHandle = await startSelfContainedServer();
    setBase(serverHandle.base);
    ctx.operator = serverHandle.operator ?? null;
    console.log(`UI test server ${BASE} (${serverHandle.dbName})`);
  }

  browser = await chromium.launch({ headless: true });
  ctx.browser = browser;

  for (const step of steps) {
    const id = step.id;
    const label = `step ${id} — ${step.label}`;
    const startedAt = Date.now();
    let failed = false;
    console.log(label);
    try {
      await step.run(ctx);
    } catch (error) {
      failed = true;
      recordFailure(`${step.label} check threw`, error);
      const files = await captureFailure(ctx, step.id, error);
      if (files.length) console.log(`failure artifacts: ${files.join(', ')}`);
      if (step.setup) {
        fatal = true;
        console.log(`stopped after setup failure in ${step.id}`);
      }
    }
    console.log(
      `${label} (${((Date.now() - startedAt) / 1000).toFixed(2)}s${failed ? ', failed' : ''})`,
    );
    if (fatal) break;
  }
} catch (error) {
  recordFailure('the UI run could not finish', error);
  const files = await captureFailure(ctx, 'run', error);
  if (files.length) console.log(`failure artifacts: ${files.join(', ')}`);
} finally {
  if (ctx.attachmentFile) {
    try {
      fs.rmSync(ctx.attachmentFile, { force: true });
    } catch {
      /* already gone */
    }
  }
  for (const account of [ctx.switcher, ctx.third, ctx.member, ctx.owner]) {
    await cleanup(account).catch((error) => {
      console.error(`cleanup failed: ${error instanceof Error ? error.message : error}`);
    });
  }
  for (const account of ctx.extraAccounts ?? []) {
    await cleanup(account).catch((error) => {
      console.error(`cleanup failed: ${error instanceof Error ? error.message : error}`);
    });
  }
  if (browser) await browser.close().catch(() => undefined);
  if (serverHandle) {
    await serverHandle.stop().catch((error) => {
      console.error(`UI test server cleanup failed: ${error instanceof Error ? error.message : error}`);
    });
  }
}

const stats = getStats();
console.log(
  stats.failures === 0
    ? `ui follow-ups passed${stats.skipped ? ` (${stats.skipped} skipped)` : ''}`
    : `ui follow-ups failed: ${stats.failures}${stats.skipped ? ` (${stats.skipped} skipped)` : ''}`,
);
process.exit(stats.failures === 0 ? 0 : 1);
