import { Suspense, lazy } from 'react';
import { useApp } from '../lib/store';
import { NewDmModal } from './direct';
import { UserProfileModal } from './userProfile';
import { ReactionRoleModal } from './reactionRole';
import { HangoutsModal } from './hangouts';
import { InboxModal, NotificationModal } from './notifications';
import {
  CategoryDelete,
  CategoryName,
  ChannelInCategory,
  CreateChannel,
} from './modalViews/categories';
import { ChannelPermissions, ChannelSettings } from './modalViews/channelSettings';
import { CreateGuild } from './modalViews/createGuild';
import { InviteModal, JoinInvite } from './modalViews/invites';
import { CustomStatusModal, ReportModal } from './modalViews/reportStatus';
import { BotModal } from './modalViews/botModal';

// Group dialogs load on demand, so their controls stay out of the first load.
const GuildSettings = lazy(() =>
  import('./guildSettings').then((module) => ({ default: module.GuildSettings })),
);
const GroupDmModal = lazy(() =>
  import('./dm/groupDmModal').then((module) => ({ default: module.GroupDmModal })),
);
const GroupSafetyModal = lazy(() =>
  import('./dm/groupSafetyModal').then((module) => ({ default: module.GroupSafetyModal })),
);
const ScheduleModal = lazy(() =>
  import('./scheduleModal').then((module) => ({ default: module.ScheduleModal })),
);
const UserSettings = lazy(() =>
  import('./userSettings').then((module) => ({ default: module.UserSettings })),
);
const ForwardModal = lazy(() =>
  import('./forwardModal').then((module) => ({ default: module.ForwardModal })),
);

export function Modals() {
  const modal = useApp((state) => state.modal);

  switch (modal.kind) {
    case 'bot-modal':
      return (
        <BotModal
          key={modal.interactionId}
          modal={{
            interactionId: modal.interactionId,
            title: modal.title,
            components: modal.components,
          }}
        />
      );
    case 'create-guild':
      return <CreateGuild />;
    case 'invite':
      return <InviteModal />;
    case 'guild-settings':
      return (
        <Suspense fallback={null}>
          <GuildSettings initialTab={modal.tab} />
        </Suspense>
      );
    case 'create-channel':
      return <CreateChannel type={modal.type} />;
    case 'category-name':
      return (
        <CategoryName
          guildId={modal.guildId}
          categoryId={modal.categoryId}
          initial={modal.initial ?? ''}
        />
      );
    case 'category-delete':
      return (
        <CategoryDelete guildId={modal.guildId} categoryId={modal.categoryId} name={modal.name} />
      );
    case 'channel-in-category':
      return (
        <ChannelInCategory
          guildId={modal.guildId}
          categoryId={modal.categoryId}
          type={modal.type}
        />
      );
    case 'channel-settings':
      return <ChannelSettings channelId={modal.channelId} />;
    case 'channel-permissions':
      return <ChannelPermissions channelId={modal.channelId} />;
    case 'reaction-role':
      return <ReactionRoleModal messageId={modal.messageId} channelId={modal.channelId} />;
    case 'user-settings':
      return (
        <Suspense fallback={null}>
          <UserSettings initialTab={modal.tab} />
        </Suspense>
      );
    case 'custom-status':
      return <CustomStatusModal />;
    case 'user-profile':
      return (
        <UserProfileModal
          userId={modal.userId}
          guildId={modal.guildId}
          snapshot={modal.snapshot}
        />
      );
    case 'join-invite':
      return <JoinInvite initialCode={modal.code ?? ''} />;
    case 'new-dm':
      return <NewDmModal />;
    case 'group-dm':
      return (
        <Suspense fallback={null}>
          <GroupDmModal dmId={modal.dmId} />
        </Suspense>
      );
    case 'group-safety':
      return (
        <Suspense fallback={null}>
          <GroupSafetyModal dmId={modal.dmId} />
        </Suspense>
      );
    case 'schedule':
      return (
        <Suspense fallback={null}>
          <ScheduleModal scope={modal.scope} targetId={modal.targetId} initial={modal.initial} />
        </Suspense>
      );
    case 'hangouts':
      return <HangoutsModal />;
    case 'notifications':
      return (
        <NotificationModal
          guildId={modal.guildId}
          channelId={modal.channelId}
          label={modal.label}
        />
      );
    case 'forward':
      return (
        <Suspense fallback={null}>
          <ForwardModal messageId={modal.messageId} />
        </Suspense>
      );
    case 'inbox':
      return <InboxModal />;
    case 'report':
      return <ReportModal target={modal.target} />;
    default:
      return null;
  }
}
