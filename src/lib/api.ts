// Server API client. The methods are grouped by domain under ./api and
// assembled here so callers keep the one `api` import.
import { accountApi } from './api/account';
import { authApi } from './api/auth';
import { billingApi } from './api/billing';
import { botsApi } from './api/bots';
import { channelsApi } from './api/channels';
import { communityApi } from './api/community';
import { uploadFile, uploadImage } from './api/core';
import { guildsApi } from './api/guilds';
import { messagesApi } from './api/messages';
import { operatorApi } from './api/operator';
import { rolesApi } from './api/roles';
import { socialApi } from './api/social';

export { ApiError } from './api/core';

export const api = {
  ...accountApi,
  ...operatorApi,
  ...authApi,
  uploadFile,
  uploadImage,
  ...rolesApi,
  ...socialApi,
  ...guildsApi,
  ...billingApi,
  ...communityApi,
  ...channelsApi,
  ...messagesApi,
  ...botsApi,
};
