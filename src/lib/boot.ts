import { api, ApiError } from './api';
import {
  applyBootstrap,
  refreshDms,
  refreshFriends,
  setActiveDm,
  store,
  toast,
} from './store';
import { startSocket } from './socket';
import { warmDmList } from './chat';

const INVITE_PATH = /^\/invite\/([a-zA-Z0-9]+)\/?$/;
const GUILD_PATH = /^\/g\/([0-9a-fA-F-]{36})\/([0-9a-fA-F-]{36})\/?$/;
export const DM_PATH = /^\/dm\/([0-9a-fA-F-]{36})\/?$/;

// The first ready render may open a conversation link; later clicks keep working.
let dmLinkHandled = false;

/** Lower-case path with no trailing slash, except the root. */
function normalizePath(rawPath: string) {
  return rawPath.toLowerCase().replace(/\/+$/, '') || '/';
}

/** The page a refresh should keep, from a normalized path. */
function viewForPath(path: string): { view: 'guild' | 'dms' | 'friends'; dmId: string | null } {
  const dm = DM_PATH.exec(path);
  if (dm) return { view: 'dms', dmId: dm[1] };
  if (path === '/friends') return { view: 'friends', dmId: null };
  if (path === '/dms') return { view: 'dms', dmId: null };
  return { view: 'guild', dmId: null };
}

/** Opens a conversation from a `/dm/<id>` link once after the first ready render. */
export function consumeDmLink(path: string): string | null {
  if (dmLinkHandled) return null;
  dmLinkHandled = true;
  return DM_PATH.exec(path)?.[1] ?? null;
}

export async function boot() {
  const bootPath = normalizePath(window.location.pathname);
  const route = viewForPath(bootPath);
  void api
    .config()
    .then((config) => {
      store.set({
        turnstileSiteKey: config.turnstileSiteKey ?? '',
        siteOrigin: config.siteOrigin ?? null,
        supportEmail: config.supportEmail || 'support@covevoice.com',
        operatorName: config.operatorName || 'the operator',
        emailSignup: Boolean(config.emailSignup),
        desktopVersion: config.desktopVersion ?? '',
        desktopMinimum: config.desktopMinimum ?? '1.0.11',
        downloadUrl: config.downloadUrl ?? '/download/windows',
        desktopOutdated: Boolean(config.desktopOutdated),
      });
    })
    .catch(() => undefined);

  // A deep link names its channel in the address. The server reads that page
  // with the sign-in payload, so the first screen does not wait twice.
  const linkedChannel = GUILD_PATH.exec(bootPath);
  // Only chat pages need the first channel page. Settings and public pages
  // keep the payload small.
  const withChannelPage = bootPath === '/' || bootPath === '/app' || Boolean(linkedChannel);

  // A DM page needs its list at once, so start it with the server payload.
  // Other pages start the lists after the payload, so a signed-out visitor
  // does not send requests that can only answer 401.
  const needsDmList = route.view !== 'guild' || Boolean(route.dmId);
  const dmsWarm = needsDmList ? refreshDms() : null;
  if (needsDmList) void refreshFriends();

  /** Finishes the load after a sign-in payload arrives, on the first try or a retry. */
  async function finishBoot(data: Awaited<ReturnType<typeof api.bootstrap>>, retry: boolean) {
    applyBootstrap(data);

    // A link from the public directory joins its server once, then opens it.
    // The address is cleaned so a reload does not join again.
    let guilds = data.guilds;
    const joinId = new URLSearchParams(window.location.search).get('join');
    if (joinId && /^[0-9a-fA-F-]{36}$/.test(joinId)) {
      if (!guilds.some((guild) => guild.id === joinId)) {
        try {
          const { guild } = await api.joinDirectory(joinId);
          guilds = [...guilds, guild];
          store.set({ guilds });
        } catch (error) {
          toast(
            error instanceof Error ? error.message : 'Could not join that server.',
            'error',
          );
        }
      }
      const url = new URL(window.location.href);
      url.searchParams.delete('join');
      window.history.replaceState({}, '', `${url.pathname}${url.search}`);
    }

    // An invitation sent by email joins once, then the address is cleaned so a
    // reload does not try the dead link again.
    let emailGuild: (typeof guilds)[number] | null = null;
    const emailCode = new URLSearchParams(window.location.search).get('emailInvite');
    if (emailCode && /^[a-f0-9]{16,64}$/i.test(emailCode)) {
      try {
        const { guild, alreadyMember } = await api.acceptEmailInvite(emailCode);
        emailGuild = guild;
        if (!guilds.some((entry) => entry.id === guild.id)) guilds = [...guilds, guild];
        store.set({ guilds });
        toast(alreadyMember ? `You are already in ${guild.name}.` : `You joined ${guild.name}.`, 'success');
      } catch (error) {
        toast(
          error instanceof Error ? error.message : 'That invitation did not work.',
          'error',
        );
      }
      const url = new URL(window.location.href);
      url.searchParams.delete('emailInvite');
      window.history.replaceState({}, '', `${url.pathname}${url.search}`);
    }

    const opened = (joinId ? guilds.find((guild) => guild.id === joinId) : null) ?? emailGuild;
    const guildHit = GUILD_PATH.exec(bootPath);
    const wanted = guildHit ? guilds.find((guild) => guild.id === guildHit[1]) : null;
    const wantedChannel = wanted?.channels.find((channel) => channel.id === guildHit?.[2]);
    const firstGuild = opened ?? guilds[0] ?? null;
    const firstText = firstGuild?.channels.find((channel) => channel.type === 'text') ?? null;
    // A deep link opens its channel straight away. Loading the default first
    // only to replace it made two reads and a visible swap.
    const openGuild = wanted && wantedChannel ? wanted : firstGuild;
    const openChannel = wanted && wantedChannel ? wantedChannel : firstText;
    // A refresh on /dms or /friends stays on that page. A refresh inside a
    // chat stays in that chat on a phone too; leaving the mobile drawer open
    // covered the conversation the reader was in.
    store.set({
      view: route.view,
      activeGuildId: openGuild ? openGuild.id : null,
      activeChannelId: openChannel ? openChannel.id : null,
      activeDmId: route.dmId,
      mobile: route.dmId || (wanted && wantedChannel) ? 'chat' : 'channels',
    });

    startSocket();
    if (!retry && dmsWarm) void dmsWarm.then(() => warmDmList());
    else {
      void (retry ? refreshDms(false) : refreshDms()).then(() => warmDmList());
      void refreshFriends();
    }

    const invite = INVITE_PATH.exec(window.location.pathname);
    if (invite) store.set({ modal: { kind: 'join-invite', code: invite[1] } });

    // A conversation link opens after the list is ready.
    if (route.dmId) showDmFromLink(route.dmId);

    if (bootPath.startsWith('/settings/server')) store.set({ modal: { kind: 'guild-settings' } });
    else if (bootPath.startsWith('/settings')) store.set({ modal: { kind: 'user-settings' } });
  }

  try {
    const data = await api.bootstrap(linkedChannel?.[2], withChannelPage);
    await finishBoot(data, false);
  } catch (error) {
    // A slow cold start, a dropped connection or a 429 is not a logout. Only
    // the server saying the session is gone sends someone back to the login
    // screen; anything else is worth another try, then a plain retry card.
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      store.set({ phase: 'anon' });
      return;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 1200 + attempt * 1800));
      try {
        const data = await api.bootstrap(linkedChannel?.[2], withChannelPage);
        await finishBoot(data, true);
        return;
      } catch (again) {
        if (again instanceof ApiError && (again.status === 401 || again.status === 403)) {
          store.set({ phase: 'anon' });
          return;
        }
      }
    }
    store.set({ phase: 'offline' });
  }
}

/** Opens a conversation from `/dm/<id>`, with its own fetch so no timing can skip it. */
async function showDmFromLink(dmId: string) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const { dms } = await api.dms();
      store.set({ dms });
      if (dms.some((entry) => entry.dm.id === dmId)) {
        setActiveDm(dmId);
        return;
      }
    } catch {
      /* retry below */
    }
    await new Promise((resolve) => window.setTimeout(resolve, 400));
  }
}
