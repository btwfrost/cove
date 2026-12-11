/**
 * The direct-message screen lives in `./dm/`. This file keeps the old import
 * path working for App, the modals and the rail.
 */
export { DmView } from './dm';
export { DmSidebar } from './dm/dmList';
export { FriendsView } from './dm/friendsView';
export { NewDmModal } from './dm/newDmModal';
export { DmRailBadge, FriendDot } from './dm/misc';
export { startDm } from './dm/shared';
export { openDms } from '../lib/store';
export { fullStamp } from '../lib/time';
