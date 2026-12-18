// Ordered UI check steps and their prerequisites.
//
// Add a new spec module by importing it, adding one step here with the step
// ids it needs, and adding it to the order. Any step can then run alone with
// `npm run check:ui -- <id>`; its prerequisites run first.
import { setupWorkspace } from './specs/setup.mjs';
import { checkRoleGroupsAndInbox } from './specs/rolesInbox.mjs';
import { checkPoll } from './specs/poll.mjs';
import { checkComposers } from './specs/composer.mjs';
import { checkMessageBasics } from './specs/messagesCore.mjs';
import { checkMessageThreads } from './specs/messagesThreads.mjs';
import { checkMessageLibrary } from './specs/messagesLibrary.mjs';
import { checkAccountSettings } from './specs/account.mjs';
import { checkAuthFlows } from './specs/auth.mjs';
import { checkResetPage } from './specs/reset.mjs';
import { checkServerSettings } from './specs/serverSettings.mjs';
import { checkServerEvents } from './specs/serverEvents.mjs';
import { checkServerOnboarding } from './specs/serverOnboarding.mjs';
import { checkServerReview } from './specs/serverReview.mjs';
import { checkServerStage } from './specs/serverStage.mjs';
import { checkServerExtras } from './specs/serverExtras.mjs';
import { setupGroupDm } from './specs/groupSetup.mjs';
import { checkPhoneLayout } from './specs/phone.mjs';
import { checkGroupSettings } from './specs/groupSettings.mjs';
import { checkGroupChat } from './specs/groupChat.mjs';
import { checkGroupSafety } from './specs/groupSafety.mjs';
import { checkScrollRefresh } from './specs/scroll.mjs';
import { checkAppearance } from './specs/appearance.mjs';
import { checkRailFolders } from './specs/folders.mjs';
import { checkPublicPages } from './specs/publicPages.mjs';
import { checkOperatorInbox } from './specs/operatorInbox.mjs';
import { checkInteractions } from './specs/interactions.mjs';
import { checkLiveVoice } from './specs/voiceLive.mjs';

const STEPS = [
  {
    id: 'setup',
    label: 'workspace setup',
    run: setupWorkspace,
    needs: [],
    setup: true,
  },
  {
    id: 'roles-inbox',
    label: 'roles and Inbox',
    run: checkRoleGroupsAndInbox,
    needs: ['setup'],
  },
  {
    id: 'poll',
    label: 'poll',
    run: checkPoll,
    needs: ['setup'],
  },
  {
    id: 'composer',
    label: 'composer',
    run: checkComposers,
    needs: ['setup'],
  },
  {
    id: 'messages-core',
    label: 'message editing, reactions and delete',
    run: checkMessageBasics,
    needs: ['setup'],
  },
  {
    id: 'messages-threads',
    label: 'message replies and threads',
    run: checkMessageThreads,
    needs: ['setup'],
  },
  {
    id: 'messages-library',
    label: 'message pins, search and saved',
    run: checkMessageLibrary,
    needs: ['setup'],
  },
  {
    id: 'account',
    label: 'account settings',
    run: checkAccountSettings,
    needs: ['setup'],
  },
  {
    id: 'auth',
    label: 'sign-up, sign-in and two-factor',
    run: checkAuthFlows,
    needs: [],
  },
  {
    id: 'reset',
    label: 'reset and password recovery',
    run: checkResetPage,
    needs: ['setup'],
  },
  {
    id: 'server-settings',
    label: 'server settings and moderation',
    run: checkServerSettings,
    needs: ['setup'],
  },
  {
    id: 'server-events',
    label: 'server events, banners, stickers and soundboard',
    run: checkServerEvents,
    needs: ['setup'],
  },
  {
    id: 'server-onboarding',
    label: 'server onboarding and membership screening',
    run: checkServerOnboarding,
    needs: ['setup'],
  },
  {
    id: 'server-review',
    label: 'membership review queue and command picker',
    run: checkServerReview,
    needs: ['setup'],
  },
  {
    id: 'server-stage',
    label: 'stage channels, hands and moderator controls',
    run: checkServerStage,
    needs: ['setup'],
  },
  {
    id: 'server-extras',
    label: 'webhooks, embeds and the welcome screen',
    run: checkServerExtras,
    needs: ['setup'],
  },
  {
    id: 'group-setup',
    label: 'group setup',
    run: setupGroupDm,
    needs: ['setup'],
    setup: true,
  },
  {
    id: 'phone',
    label: 'phone layout',
    run: checkPhoneLayout,
    needs: ['setup', 'group-setup'],
  },
  {
    id: 'group-settings',
    label: 'group settings',
    run: checkGroupSettings,
    needs: ['setup', 'group-setup'],
  },
  {
    id: 'group-chat',
    label: 'group chat',
    run: checkGroupChat,
    needs: ['setup', 'group-setup', 'group-settings'],
  },
  {
    id: 'group-safety',
    label: 'group safety',
    run: checkGroupSafety,
    needs: ['setup', 'group-setup', 'group-settings'],
  },
  {
    id: 'scroll',
    label: 'scroll refresh',
    run: checkScrollRefresh,
    needs: ['setup'],
  },
  {
    id: 'appearance',
    label: 'appearance sync',
    run: checkAppearance,
    needs: ['setup'],
  },
  {
    id: 'folders',
    label: 'server folders',
    run: checkRailFolders,
    needs: ['setup'],
  },
  {
    id: 'public-pages',
    label: 'public pages',
    run: checkPublicPages,
    needs: ['setup'],
  },
  {
    id: 'operator-inbox',
    label: 'operator inbox',
    run: checkOperatorInbox,
    needs: ['setup'],
  },
  {
    id: 'interactions',
    label: 'connection, keyboard and menus',
    run: checkInteractions,
    needs: ['setup'],
  },
  {
    id: 'voice-live',
    label: 'live voice UI events',
    run: checkLiveVoice,
    needs: ['setup'],
  },
];

const ALL_MESSAGE_STEPS = ['messages-core', 'messages-threads', 'messages-library'];
const GROUP_CHAT_STEPS = ['group-chat', 'group-safety'];

const ALIASES = {
  roles: ['roles-inbox'],
  inbox: ['roles-inbox'],
  rolesinbox: ['roles-inbox'],
  groupsettings: ['group-settings'],
  groupchat: GROUP_CHAT_STEPS,
  'group-chat-and-safety': GROUP_CHAT_STEPS,
  groupsetup: ['group-setup'],
  messages: ALL_MESSAGE_STEPS,
  'message-actions': ALL_MESSAGE_STEPS,
  public: ['public-pages'],
  pages: ['public-pages'],
  admin: ['operator-inbox'],
  operator: ['operator-inbox'],
  keyboard: ['interactions'],
  offline: ['interactions'],
  menus: ['interactions'],
  voice: ['voice-live'],
  events: ['server-events'],
  stickers: ['server-events'],
  soundboard: ['server-events'],
  onboarding: ['server-onboarding'],
  review: ['server-review'],
  stage: ['server-stage'],
  extras: ['server-extras'],
};

function resolveSteps(requested = []) {
  const byId = new Map(STEPS.map((step) => [step.id, step]));
  if (!requested.length) return STEPS;
  const wanted = new Set();
  for (const raw of requested) {
    for (const part of String(raw).split(',')) {
      const name = part.trim().toLowerCase();
      if (!name) continue;
      const ids = ALIASES[name] ?? [name];
      for (const id of ids) {
        if (!byId.has(id)) {
          throw new Error(
            `Unknown UI check "${name}". Available checks: ${STEPS.map((step) => step.id).join(', ')}`,
          );
        }
        wanted.add(id);
      }
    }
  }
  if (!wanted.size) return STEPS;
  const addNeeds = (id) => {
    for (const need of byId.get(id)?.needs ?? []) {
      if (wanted.has(need)) continue;
      wanted.add(need);
      addNeeds(need);
    }
  };
  for (const id of [...wanted]) addNeeds(id);
  return STEPS.filter((step) => wanted.has(step.id));
}

export { STEPS, resolveSteps };
