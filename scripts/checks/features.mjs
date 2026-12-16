// End-to-end feature checks against a throwaway server and database.
//
//   npm run check:features
//
// The test makes its own database on the configured Postgres, starts the real
// server on a free port, and removes the database afterwards. A remote database
// needs COVE_FEATURE_TEST=1, so a stray .env cannot change production by
// accident.
//
// The flow lives in ./features: setup starts the server and accounts, and each
// ordered spec module covers one feature area with the same shared context.

import test from 'node:test';
import { ALLOWED, SKIP, createFeatureContext } from './features/setup.mjs';
import { runAccountAndBillingChecks } from './features/specs/account.mjs';
import { runGuildAndTemplateChecks } from './features/specs/guild.mjs';
import { runRoleAndReactionChecks } from './features/specs/roles.mjs';
import { runReplyHangoutDmChecks } from './features/specs/repliesDm.mjs';
import { runSearchUploadAndAccessChecks } from './features/specs/limits.mjs';
import { runMentionAndNoticeChecks } from './features/specs/notices.mjs';
import { runHangoutVoiceChecks } from './features/specs/hangoutVoice.mjs';
import { runEmojiAndSavedChecks } from './features/specs/emojiSaved.mjs';
import { runPollChecks } from './features/specs/polls.mjs';
import { runDiscordImportChecks } from './features/specs/discordImport.mjs';
import { runFirstWeekMetricChecks } from './features/specs/metrics.mjs';
import { runGroupDmChecks } from './features/specs/groupDms.mjs';
import { runGroupNoticeInviteCallChecks } from './features/specs/noticesCalls.mjs';
import { runReportAndSessionChecks } from './features/specs/reportsDevices.mjs';
import { runDraftAndScheduledChecks } from './features/specs/draftsScheduled.mjs';
import { runAppearanceLayoutAndPageChecks } from './features/specs/appearancePages.mjs';

test('server features', ALLOWED ? {} : { skip: SKIP }, async (t) => {
  const ctx = await createFeatureContext(t);
  await runAccountAndBillingChecks(ctx);
  await runGuildAndTemplateChecks(ctx);
  await runRoleAndReactionChecks(ctx);
  await runReplyHangoutDmChecks(ctx);
  await runSearchUploadAndAccessChecks(ctx);
  await runMentionAndNoticeChecks(ctx);
  await runHangoutVoiceChecks(ctx);
  await runEmojiAndSavedChecks(ctx);
  await runPollChecks(ctx);
  await runDiscordImportChecks(ctx);
  await runFirstWeekMetricChecks(ctx);
  await runGroupDmChecks(ctx);
  await runGroupNoticeInviteCallChecks(ctx);
  await runReportAndSessionChecks(ctx);
  await runDraftAndScheduledChecks(ctx);
  await runAppearanceLayoutAndPageChecks(ctx);
});
