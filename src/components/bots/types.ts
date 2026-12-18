export type BotServer = { id: string; name: string };

export type DeveloperBot = {
  id: string;
  username: string;
  displayName: string;
  avatarColor: string;
  avatarUrl: string | null;
  bannerUrl: string | null;
  bio: string | null;
  ownerId: string;
  createdAt: number;
  servers: BotServer[];
  scopes: string[];
  intents: number;
  oauth: { clientId: string; redirectUris: string[]; hasSecret: boolean };
};

export type Listing = { description: string; listed: boolean };
