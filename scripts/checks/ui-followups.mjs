// The UI follow-up flow for roles, the Inbox, composers, reset, group DMs,
// scroll refresh, appearance and server folders.
//
// It starts nothing itself. Point UI_BASE at a running server with sign-up on
// and mail off (the CI call job does this). Shared helpers live in ./ui;
// each flow step lives in ./ui/specs and shares one browser session through ctx.
import fs from 'node:fs';
import { chromium } from 'playwright';
import { cleanup, getFailures } from './ui/harness.mjs';
import { setupWorkspace } from './ui/specs/setup.mjs';
import { checkRoleGroupsAndInbox } from './ui/specs/rolesInbox.mjs';
import { checkPoll } from './ui/specs/poll.mjs';
import { checkComposers } from './ui/specs/composer.mjs';
import { checkAccountSettings } from './ui/specs/account.mjs';
import { checkResetPage } from './ui/specs/reset.mjs';
import { setupGroupDm } from './ui/specs/groupSetup.mjs';
import { checkGroupSettings } from './ui/specs/groupSettings.mjs';
import { checkGroupChatAndSafety } from './ui/specs/groupChat.mjs';
import { checkScrollRefresh } from './ui/specs/scroll.mjs';
import { checkAppearance } from './ui/specs/appearance.mjs';
import { checkRailFolders } from './ui/specs/folders.mjs';

const browser = await chromium.launch({ headless: true });
const ctx = { browser, attachmentFile: null };
try {
  await setupWorkspace(ctx);
  await checkRoleGroupsAndInbox(ctx);
  await checkPoll(ctx);
  await checkComposers(ctx);
  await checkAccountSettings(ctx);
  await checkResetPage(ctx);
  await setupGroupDm(ctx);
  await checkGroupSettings(ctx);
  await checkGroupChatAndSafety(ctx);
  await checkScrollRefresh(ctx);
  await checkAppearance(ctx);
  await checkRailFolders(ctx);
} finally {
  if (ctx.attachmentFile) fs.rmSync(ctx.attachmentFile, { force: true });
  await cleanup(ctx.switcher);
  await cleanup(ctx.third);
  await cleanup(ctx.member);
  await cleanup(ctx.owner);
  await browser.close().catch(() => undefined);
}

const failures = getFailures();
console.log(failures === 0 ? 'ui follow-ups passed' : `ui follow-ups failed: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
