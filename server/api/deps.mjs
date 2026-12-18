// Builds the shared dependency object passed to every API route group.
import { requireAuth } from '../auth.mjs';
import { sendToUser } from '../hub.mjs';
import { channelAccess } from '../perms.mjs';
import { take } from '../rate.mjs';
import {
  CONTACT_TOPICS,
  IMAGE_KINDS,
  MAX_IMAGE,
  MAX_MESSAGE,
  MAX_NOTE,
  MAX_VIDEO,
  REPORT_REASONS,
  UUID,
  now,
} from './constants.mjs';
import { clean, contactText, fail } from './http.mjs';
import { audioMime, imageMime, mediaTypes, ownsMedia, videoMime } from './media.mjs';
import { parsePermissions, roleColor, shapeRole } from './roles.mjs';
import { reactionsFor, replyInfoFor, shapeMessage } from './messages.mjs';
import {
  afterMembershipChange,
  memberPayload,
  memberTimeout,
  membership,
} from './members.mjs';
import { auditLog } from './moderation.mjs';
import { channelFor } from './channels.mjs';
import { acceptSecondFactor } from './security.mjs';
import { announceJoin, createGuildFor, guildPayload, newInvite } from './guilds.mjs';

// Every action limit lives in server/rate.mjs. This wrapper keeps the name and
// shape the routers already use.
function rateLimit(key, max, windowMs) {
  return take(key, max, windowMs);
}

export function createDeps() {
  return {
    requireAuth,
    fail,
    rateLimit,
    now,
    imageMime,
    videoMime,
    audioMime,
    mediaTypes,
    contactText,
    ownsMedia,
    roleColor,
    parsePermissions,
    shapeRole,
    clean,
    membership,
    afterMembershipChange,
    memberPayload,
    memberTimeout,
    auditLog,
    channelFor,
    channelAccess,
    acceptSecondFactor,
    announceJoin,
    sendToUser,
    reactionsFor,
    shapeMessage,
    replyInfoFor,
    guildPayload,
    newInvite,
    createGuildFor,
    MAX_MESSAGE,
    MAX_IMAGE,
    MAX_VIDEO,
    UUID,
    IMAGE_KINDS,
    CONTACT_TOPICS,
    MAX_NOTE,
    REPORT_REASONS,
  };
}
