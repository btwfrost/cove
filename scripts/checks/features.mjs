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
import { runModerationVoiceChecks } from './features/specs/moderationVoice.mjs';
import { runSafetyApiChecks } from './features/specs/safetyApi.mjs';
import { runSafetyConcurrencyChecks } from './features/specs/safetyConcurrency.mjs';
import { runVoiceAdmissionChecks } from './features/specs/voiceAdmission.mjs';
import { runVoicePrivacyChecks } from './features/specs/voicePrivacy.mjs';
import { runVoiceResilienceChecks } from './features/specs/voiceResilience.mjs';
import { runVoicePeerChecks } from './features/specs/voicePeers.mjs';
import { runOperatorVoiceChecks } from './features/specs/operatorVoice.mjs';
import { runCommunityFeatureChecks } from './features/specs/community.mjs';
import { runEventAndBannerChecks } from './features/specs/events.mjs';
import { runStickerAndSoundboardChecks } from './features/specs/stickersSoundboard.mjs';
import { runOnboardingChecks } from './features/specs/onboarding.mjs';
import { runStageChecks } from './features/specs/stage.mjs';
import { runReviewQueueChecks } from './features/specs/reviewQueue.mjs';
import { runBotPlatformChecks } from './features/specs/botPlatform.mjs';
import { runWebhookEmbedChecks } from './features/specs/webhooksEmbeds.mjs';
import { runSfuChecks } from './features/specs/sfu.mjs';
import { runWelcomeChecks } from './features/specs/welcome.mjs';
import { runStageQueueChecks } from './features/specs/stageQueue.mjs';
import { runWebUpdateChecks } from './features/specs/webUpdate.mjs';

const STEPS = [
  ['account.mjs — account and billing', runAccountAndBillingChecks],
  ['guild.mjs — guilds and templates', runGuildAndTemplateChecks],
  ['roles.mjs — roles and reactions', runRoleAndReactionChecks],
  ['repliesDm.mjs — replies, hangouts and DMs', runReplyHangoutDmChecks],
  ['limits.mjs — search, upload and access', runSearchUploadAndAccessChecks],
  ['notices.mjs — mentions and notices', runMentionAndNoticeChecks],
  ['hangoutVoice.mjs — hangout voice', runHangoutVoiceChecks],
  ['emojiSaved.mjs — emoji and saved', runEmojiAndSavedChecks],
  ['polls.mjs — polls', runPollChecks],
  ['discordImport.mjs — Discord import', runDiscordImportChecks],
  ['metrics.mjs — first-week metrics', runFirstWeekMetricChecks],
  ['groupDms.mjs — group DMs', runGroupDmChecks],
  ['noticesCalls.mjs — group notices, invites and calls', runGroupNoticeInviteCallChecks],
  ['reportsDevices.mjs — reports and sessions', runReportAndSessionChecks],
  ['draftsScheduled.mjs — drafts and scheduled', runDraftAndScheduledChecks],
  ['appearancePages.mjs — appearance, layout and pages', runAppearanceLayoutAndPageChecks],
  ['moderationVoice.mjs — live voice events on moderation actions', runModerationVoiceChecks],
  ['safetyApi.mjs — operator safety API matrix', runSafetyApiChecks],
  ['safetyConcurrency.mjs — concurrent safety writes and audit rollback', runSafetyConcurrencyChecks],
  ['voiceAdmission.mjs — cross-machine capacities and action races', runVoiceAdmissionChecks],
  ['voicePrivacy.mjs — hidden rooms, DMs and groups', runVoicePrivacyChecks],
  ['voiceResilience.mjs — restarts, network faults and health counters', runVoiceResilienceChecks],
  ['voicePeers.mjs — two-machine voice and safety events', runVoicePeerChecks],
  ['operatorVoice.mjs — live voice events on operator actions', runOperatorVoiceChecks],
  ['community.mjs — requests, forums, nicknames, AutoMod and link previews', runCommunityFeatureChecks],
  ['events.mjs — server events, RSVPs and server banners', runEventAndBannerChecks],
  ['stickersSoundboard.mjs — stickers and soundboard', runStickerAndSoundboardChecks],
  ['onboarding.mjs — server rules and membership screening', runOnboardingChecks],
  ['stage.mjs — stage channels, hands and moderator controls', runStageChecks],
  ['reviewQueue.mjs — membership review queue', runReviewQueueChecks],
  ['botPlatform.mjs — bot gateway, slash commands and interactions', runBotPlatformChecks],
  ['webhooksEmbeds.mjs — webhooks and embeds', runWebhookEmbedChecks],
  ['sfu.mjs — SFU token minting', runSfuChecks],
  ['welcome.mjs — server welcome screen', runWelcomeChecks],
  ['stageQueue.mjs — ordered stage speaker queue', runStageQueueChecks],
  ['webUpdate.mjs — web update manifest for open apps', runWebUpdateChecks],
];

function stopAt(step, error) {
  if (error instanceof Error) {
    error.message = `feature check stopped at ${step}: ${error.message}`;
    return error;
  }
  return new Error(`feature check stopped at ${step}: ${String(error)}`);
}

test('server features', ALLOWED ? {} : { skip: SKIP }, async (t) => {
  const setupStep = 'setup.mjs — throwaway server and accounts';
  t.diagnostic(`feature step ${setupStep}`);
  let ctx;
  try {
    ctx = await createFeatureContext(t);
  } catch (error) {
    throw stopAt(setupStep, error);
  }
  for (const [index, [name, run]] of STEPS.entries()) {
    const step = `${index + 1}/${STEPS.length} ${name}`;
    t.diagnostic(`feature step ${step}`);
    try {
      await run(ctx);
    } catch (error) {
      throw stopAt(step, error);
    }
  }
});
