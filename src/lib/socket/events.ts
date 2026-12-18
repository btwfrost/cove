// Routes live socket events to their domain handlers.
import { openModal } from '../store';
import type { BotModalRow } from '../types';
import {
  handleDmCall,
  handleDmCallActive,
  handleDmCallEnd,
  handleDmInvite,
  handleDmMissed,
} from './events/calls';
import {
  handleDmChange,
  handleDmCreate,
  handleDmDelete,
  handleDmRead,
  handleDmRemoved,
  handleDmTyping,
  handleDmUpdate,
  handleFriendChange,
} from './events/dms';
import {
  handleChannelCreate,
  handleChannelDelete,
  handleChannelPermissions,
  handleChannelUpdate,
  handleGuildEmojis,
  handleGuildEvents,
  handleGuildLayout,
  handleGuildMembersRemovedDelete,
  handleGuildReview,
  handleGuildReviewResult,
  handleGuildScreening,
  handleGuildSounds,
  handleGuildStickers,
  handleGuildUpdateOrJoin,
  handleGuildWelcome,
} from './events/guilds';
import {
  handleMessageCreate,
  handleMessageDelete,
  handleMessagePin,
  handleMessageUpdate,
} from './events/messages';
import {
  handlePong,
  handlePresence,
  handleReady,
  handleReadyRegions,
  handleSecurityAlert,
  handleTyping,
  handleUserUpdate,
} from './events/presence';
import {
  handleRtc,
  handleVoiceError,
  handleVoiceJoin,
  handleVoiceJoined,
  handleVoiceLeave,
  handleVoiceSoundboard,
  handleVoiceSoundboardError,
  handleVoiceStage,
  handleVoiceStageError,
  handleVoiceState,
} from './events/voice';

export function dispatch(payload: Record<string, unknown>) {
  const type = String(payload.type ?? '');
  switch (type) {
    case 'pong':
      handlePong();
      return;
    case 'ready':
      handleReady(payload);
      return;
    case 'ready:regions':
      handleReadyRegions(payload);
      return;
    case 'presence':
      handlePresence(payload);
      return;
    case 'user:update':
      handleUserUpdate(payload);
      return;
    case 'typing':
      handleTyping(payload);
      return;
    case 'message:create':
      handleMessageCreate(payload);
      return;
    case 'message:update':
      handleMessageUpdate(payload);
      return;
    case 'message:pin':
      handleMessagePin(payload);
      return;
    case 'message:delete':
      handleMessageDelete(payload);
      return;
    case 'guild:update':
    case 'guild:join':
      handleGuildUpdateOrJoin(payload);
      return;
    case 'guild:screening':
      handleGuildScreening(payload);
      return;
    case 'guild:review':
      handleGuildReview(payload);
      return;
    case 'guild:review-result':
      handleGuildReviewResult(payload);
      return;
    case 'guild:welcome':
      handleGuildWelcome(payload);
      return;
    case 'guild:members':
    case 'guild:removed':
    case 'guild:delete':
      handleGuildMembersRemovedDelete(payload);
      return;
    case 'channel:create':
      handleChannelCreate(payload);
      return;
    case 'channel:update':
      handleChannelUpdate(payload);
      return;
    case 'channel:permissions':
      handleChannelPermissions(payload);
      return;
    case 'guild:emojis':
      handleGuildEmojis(payload);
      return;
    case 'guild:layout':
      handleGuildLayout();
      return;
    case 'guild:events':
      handleGuildEvents(payload);
      return;
    case 'guild:stickers':
      handleGuildStickers(payload);
      return;
    case 'guild:sounds':
      handleGuildSounds(payload);
      return;
    case 'channel:delete':
      handleChannelDelete(payload);
      return;
    case 'voice:join':
      handleVoiceJoin(payload);
      return;
    case 'voice:leave':
      handleVoiceLeave(payload);
      return;
    case 'voice:state':
      handleVoiceState(payload);
      return;
    case 'voice:soundboard':
      handleVoiceSoundboard(payload);
      return;
    case 'voice:soundboard-error':
      handleVoiceSoundboardError(payload);
      return;
    case 'voice:stage':
      handleVoiceStage(payload);
      return;
    case 'voice:stage-error':
      handleVoiceStageError(payload);
      return;
    case 'voice:joined':
      handleVoiceJoined(payload);
      return;
    case 'dm:call':
      handleDmCall(payload);
      return;
    case 'security:alert':
      handleSecurityAlert(payload);
      return;
    case 'dm:missed':
      handleDmMissed(payload);
      return;
    case 'dm:call-active':
      handleDmCallActive(payload);
      return;
    case 'dm:invite':
      handleDmInvite(payload);
      return;
    case 'dm:call-end':
      handleDmCallEnd(payload);
      return;
    case 'voice:error':
      handleVoiceError(payload);
      return;
    case 'friend:request':
    case 'friend:accept':
    case 'friend:remove':
      handleFriendChange(payload, type);
      return;
    case 'dm:create':
      handleDmCreate(payload);
      return;
    case 'dm:change':
      handleDmChange(payload);
      return;
    case 'dm:removed':
      handleDmRemoved(payload);
      return;
    case 'dm:update':
      handleDmUpdate(payload);
      return;
    case 'dm:delete':
      handleDmDelete(payload);
      return;
    case 'dm:read':
      handleDmRead(payload);
      return;
    case 'dm:typing':
      handleDmTyping(payload);
      return;
    case 'rtc':
      handleRtc(payload);
      return;
    case 'modal:open':
      openModal({
        kind: 'bot-modal',
        interactionId: String(payload.interactionId ?? ''),
        customId: String(payload.customId ?? ''),
        title: String(payload.title ?? 'Form'),
        components: Array.isArray(payload.components)
          ? (payload.components as BotModalRow[])
          : [],
        channelId: typeof payload.channelId === 'string' ? payload.channelId : undefined,
        guildId: typeof payload.guildId === 'string' ? payload.guildId : undefined,
        messageId: typeof payload.messageId === 'string' ? payload.messageId : null,
      });
      return;
    default:
      return;
  }
}
