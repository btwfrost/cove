import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Download, X } from 'lucide-react';
import { api, ApiError } from './lib/api';
import {
  applyBootstrap,
  closeModal,
  setActiveDm,
  incomingRequests,
  refreshDms,
  refreshFriends,
  store,
  toast,
  unreadCount,
  useApp,
} from './lib/store';
import { startSocket, stopSocket } from './lib/socket';
import { AuthScreen } from './components/AuthScreen';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
  ChannelSidebar,
  GuildRail,
  MemberSidebar,
  VoiceDock,
  VoicePictures,
} from './components/panels';
import { ChatView } from './components/chat';
import { warmDmList } from './lib/chat';
import { DmSidebar, DmView } from './components/direct';
import { LegalPage } from './components/legal';
import { ContactPage } from './components/contact';
import { StatusPage } from './components/status';
import { DonatePage, PlansPage, SupportPage } from './components/support';
import { ResetPage } from './components/reset';
import { BotsPage } from './components/bots';
import { CallRinger } from './components/dm/callRinger';
import { PushToTalk } from './components/layout/pushToTalk';
import { DmCallDock } from './components/dm/dmCallDock';
import { MobileTabs } from './components/layout/mobileTabs';
import { Modals } from './components/modals';
import { Palette } from './components/Palette';
import { Toasts } from './components/Toasts';
import { InstallHint } from './components/installHint';
import { Logo } from './components/ui';
import { useDesktopOutdated } from './lib/desktopVersion';
import { syncBackgroundFromUser } from './lib/appearanceSync';

const INVITE_PATH = /^\/invite\/([a-zA-Z0-9]+)\/?$/;
const DM_INVITE_PATH = /^\/dm-invite\/([A-Za-z0-9_-]{4,64})\/?$/;
const DmInviteJoin = lazy(() =>
  import('./components/dm/dmInviteJoin').then((module) => ({ default: module.DmInviteJoin })),
);
const AdminPage = lazy(() =>
  import('./components/admin').then((module) => ({ default: module.AdminPage })),
);
const GUILD_PATH = /^\/g\/([0-9a-fA-F-]{36})\/([0-9a-fA-F-]{36})\/?$/;
const DM_PATH = /^\/dm\/([0-9a-fA-F-]{36})\/?$/;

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

async function boot() {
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

export default function App() {
  const phase = useApp((state) => state.phase);
  const view = useApp((state) => state.view);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // A background tab still needs its badge. An open channel or conversation is
  // only "read" while this window has focus.
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const sync = () => setFocused(document.hasFocus());
    window.addEventListener('focus', sync);
    window.addEventListener('blur', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);

  const unreadChannels = useApp((state) =>
    state.guilds.reduce(
      (total, guild) =>
        total +
        guild.channels.filter(
          (channel) => channel.type === 'text' && unreadCount(state, channel.id) > 0,
        ).length,
      0,
    ),
  );
  const backgroundUrl = useApp((state) => state.user?.backgroundUrl ?? null);
  // An uploaded background follows the account. It never replaces a picture
  // link the person chose on this device.
  useEffect(() => {
    syncBackgroundFromUser(backgroundUrl);
  }, [backgroundUrl]);

  const activeChannelUnread = useApp((state) =>
    state.activeChannelId && unreadCount(state, state.activeChannelId) > 0 ? 1 : 0,
  );
  const unreadDirect = useApp(
    (state) =>
      state.dms.reduce((total, entry) => total + Math.max(0, entry.unread), 0) +
      incomingRequests(state),
  );
  const activeDmUnread = useApp(
    (state) => state.dms.find((entry) => entry.dm.id === state.activeDmId)?.unread ?? 0,
  );
  // An open channel or conversation is only read while its own view is in
  // front. Reading DMs must not hide a guild channel that is still unread.
  const unread =
    unreadChannels -
    (focused && view === 'guild' ? activeChannelUnread : 0) +
    unreadDirect -
    (focused && view === 'dms' ? Math.max(0, activeDmUnread) : 0);

  useEffect(() => {
    document.title = unread > 0 ? `(${unread}) Cove` : 'Cove — voice that keeps up';
  }, [unread]);

  useEffect(() => {
    if (phase === 'loading') void boot();
  }, [phase]);

  useEffect(() => () => stopSocket(), []);

  // Keep the address bar honest: /g/<server>/<channel> and /dm/<id> follow you.
  const activeGuildId = useApp((state) => state.activeGuildId);
  const activeChannelId = useApp((state) => state.activeChannelId);
  const activeDmId = useApp((state) => state.activeDmId);
  useEffect(() => {
    if (phase !== 'ready') return;
    const here = window.location.pathname;
    // A /dm/<id> link wins over the default channel, once, at start-up.
    if (!dmLinkHandled) {
      dmLinkHandled = true;
      const linked = DM_PATH.exec(here);
      if (linked && linked[1] !== activeDmId) {
        setActiveDm(linked[1]);
        return;
      }
    }
    if (
      /^\/(settings|terms|privacy|rules|contact|status|admin|bots|invite|dm-invite|support|plans|pricing|donate)/.test(here)
    ) {
      return;
    }
    let next = '/';
    if (activeDmId) next = `/dm/${activeDmId}`;
    else if (view === 'friends') next = '/friends';
    else if (view === 'guild' && activeGuildId && activeChannelId) {
      next = `/g/${activeGuildId}/${activeChannelId}`;
    } else if (view === 'dms') next = '/dms';
    if (next !== here) window.history.replaceState({}, '', next);
  }, [phase, view, activeGuildId, activeChannelId, activeDmId]);

  // Browser Back from /settings returns to the app, not to a blank shell.
  useEffect(() => {
    function onPop() {
      const path = window.location.pathname.replace(/\/+$/, '/').toLowerCase();
      const modal = store.get().modal.kind;
      const open = modal === 'user-settings' || modal === 'guild-settings';
      if (path === '/' && open) closeModal();
    }
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (event.key === 'Escape') {
        if (paletteOpen) setPaletteOpen(false);
        else if (!typing) closeModal();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paletteOpen]);

  if (phase === 'loading') return <Splash />;
  if (phase === 'offline') return <NoConnection onRetry={() => store.set({ phase: 'loading' })} />;

  const legalPath = window.location.pathname.replace(/\/+$/, '').toLowerCase();
  if (legalPath === '/terms' || legalPath === '/privacy' || legalPath === '/rules') {
    return <LegalPage path={legalPath} />;
  }
  if (legalPath === '/contact') return <ContactPage />;
  if (legalPath === '/status') return <StatusPage />;
  if (legalPath === '/donate') return <DonatePage />;
  if (legalPath === '/plans' || legalPath === '/pricing') return <PlansPage />;
  if (legalPath === '/support') {
    // A donation that started before this split returns to /support.
    return new URLSearchParams(window.location.search).has('donation') ? <DonatePage /> : <SupportPage />;
  }
  if (legalPath === '/reset') return <ResetPage />;
  if (legalPath === '/admin') {
    return (
      <Suspense fallback={<Splash />}>
        <AdminPage />
      </Suspense>
    );
  }

  if (phase === 'anon')
    return (
      <>
        <AuthScreen onDone={() => void boot()} />
        <DesktopNotice />
      </>
    );
  if (legalPath === '/bots') return <BotsPage />;

  const dmInvite = DM_INVITE_PATH.exec(window.location.pathname);
  if (dmInvite) {
    return (
      <Suspense fallback={<Splash />}>
        <DmInviteJoin code={dmInvite[1]} />
      </Suspense>
    );
  }

  return (
    <>
      <Workspace />
      <CallRinger />
      <PushToTalk />
      <DmCallDock />
      <VoicePictures />
      <Modals />
      <InstallHint />
      <Toasts />
      {paletteOpen ? <Palette onClose={() => setPaletteOpen(false)} /> : null}
    </>
  );
}

function Splash() {
  return (
    <div className="flex h-[100dvh] w-full flex-col items-center justify-center gap-5 bg-ink-900">
      <div className="animate-pulse">
        <Logo size={64} />
      </div>
      <p className="font-display text-sm tracking-[0.2em] text-slate-600">COVE</p>
    </div>
  );
}

/** Shown only after a slow start failed twice. It never signs anyone out. */
function NoConnection({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex h-[100dvh] w-full flex-col items-center justify-center gap-4 bg-ink-900 px-6 text-center">
      <Logo size={56} />
      <h1 className="font-display text-xl font-semibold text-white">Cove is taking a while</h1>
      <p className="max-w-sm text-sm leading-relaxed text-slate-400">
        The server did not answer. Your session is still here, so a retry should take you
        straight back in.
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-[3px] bg-tide-400 px-4 py-2 text-sm font-semibold text-white transition hover:bg-tide-500"
      >
        Try again
      </button>
    </div>
  );
}

/** A fixed reminder for a Windows build that cannot sign in any more. */
function DesktopNotice() {
  const outdated = useDesktopOutdated();
  const downloadUrl = useApp((state) => state.downloadUrl);
  const [closed, setClosed] = useState(false);
  if (!outdated || closed) return null;

  return (
    <div
      role="status"
      className="fixed bottom-0 left-0 right-0 z-[70] border-t border-amber-400/30 bg-ink-850/98 px-3 py-2 text-amber-100 shadow-panel backdrop-blur"
    >
      <div className="mx-auto flex max-w-3xl items-center gap-2">
        <Download size={15} className="shrink-0 text-amber-300" />
        <p className="min-w-0 flex-1 text-xs leading-snug">
          <span className="font-semibold">Update Cove.</span>{' '}
          {outdated.current === 'older'
            ? 'This build is out of date.'
            : `This build is ${outdated.current}.`}{' '}
          {outdated.latest} is ready. Update to get the newest fixes.
        </p>
        <a
          href={downloadUrl || '/download/windows'}
          className="shrink-0 rounded-lg bg-amber-300 px-2.5 py-1 text-xs font-semibold text-ink-900 hover:bg-amber-200"
        >
          Download
        </a>
        <button
          type="button"
          onClick={() => setClosed(true)}
          aria-label="Close update notice"
          className="shrink-0 rounded-md p-1 text-amber-200/70 hover:bg-white/10 hover:text-amber-100"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}

function Workspace() {
  const mobile = useApp((state) => state.mobile);
  const desktopOutdated = useDesktopOutdated();
  const voiceChannel = useApp((state) => state.voice.channelId);
  const socketState = useApp((state) => state.socketState);
  const view = useApp((state) => state.view);
  const everOpen = useRef(false);
  const [paused, setPaused] = useState(false);
  const [offline, setOffline] = useState(() =>
    typeof navigator === 'undefined' ? false : !navigator.onLine,
  );

  // Only complain after a connection that worked drops for a moment. A first
  // load, or a tab waking from sleep, stays quiet until it is worth a word.
  useEffect(() => {
    if (socketState === 'open') {
      everOpen.current = true;
      setPaused(false);
      return;
    }
    if (socketState !== 'closed' || !everOpen.current) return;
    const id = window.setTimeout(() => setPaused(true), 3000);
    return () => window.clearTimeout(id);
  }, [socketState]);

  useEffect(() => {
    const on = () => setOffline(false);
    const off = () => setOffline(true);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  return (
    <div className={`fixed inset-0 flex w-full flex-col overflow-hidden pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] text-slate-200 ${desktopOutdated ? 'pb-9' : ''}`}>
      <div className="relative flex min-h-0 flex-1">
      <div
        onClick={() => store.set({ mobile: 'chat' })}
        aria-hidden="true"
        className={`fixed inset-0 z-30 bg-black/55 backdrop-blur-[2px] transition-opacity duration-200 md:hidden ${
          mobile === 'channels' ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      />

      {/* One menu, two places. On a phone it slides over the chat; on a wide
          screen the same element sits in the flow. */}
      <div
        className={`absolute inset-y-0 left-0 z-40 flex h-full w-[86%] max-w-[330px] shrink-0 overflow-hidden rounded-r-2xl bg-ink-850 shadow-panel transition-transform duration-200 ease-out md:static md:z-auto md:w-auto md:max-w-none md:translate-x-0 md:rounded-none md:bg-transparent md:shadow-none ${
          mobile === 'channels' ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <GuildRail />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-none">
          {view === 'guild' ? <ChannelSidebar /> : <DmSidebar />}
        </div>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        <ErrorBoundary compact>{view === 'guild' ? <ChatView /> : <DmView />}</ErrorBoundary>
      </div>

      {view === 'guild' ? <MemberSidebar /> : null}

      {view === 'guild' && mobile === 'members' ? (
        <>
          <div
            onClick={() => store.set({ mobile: 'chat' })}
            aria-hidden="true"
            className="fixed inset-0 z-30 bg-black/45 backdrop-blur-[1px] xl:hidden"
          />
          <div
            role="dialog"
            aria-label="Members"
            className="fixed inset-0 z-40 flex flex-col bg-ink-850 pt-[env(safe-area-inset-top)] md:inset-y-0 md:left-auto md:right-0 md:w-[240px] md:border-l md:border-white/[0.04] md:pt-0 xl:hidden"
          >
            <div className="flex h-14 shrink-0 items-center gap-2 border-b border-white/[0.04] px-3 md:h-12">
              <button
                type="button"
                onClick={() => store.set({ mobile: 'chat' })}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-ink-700 hover:text-white md:hidden"
                aria-label="Back"
              >
                <ArrowLeft size={18} />
              </button>
              <span className="flex-1 text-sm font-semibold text-white">Members</span>
              <button
                type="button"
                onClick={() => store.set({ mobile: 'chat' })}
                className="hidden rounded-lg p-1.5 text-slate-400 hover:bg-ink-700 hover:text-white md:block"
                aria-label="Close members"
              >
                <X size={18} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <MemberSidebar mobile />
            </div>
          </div>
        </>
      ) : null}

      {paused ? (
        <div
          role="status"
          className="pointer-events-none fixed left-1/2 top-3 z-[55] flex max-w-[92vw] -translate-x-1/2 items-center gap-2 rounded-full border border-amber-400/30 bg-ink-800/95 px-3 py-1.5 text-xs font-medium text-amber-200 shadow-panel"
        >
          <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-300" />
          <span className="truncate">
            {offline ? 'You are offline. Live updates are paused.' : 'Live updates paused — reconnecting'}
          </span>
        </div>
      ) : null}

      {voiceChannel ? (
        <div className="pointer-events-none fixed bottom-[calc(3.5rem+env(safe-area-inset-bottom))] left-0 right-0 z-30 flex justify-center pb-2 md:hidden">
          <div className="pointer-events-auto w-full max-w-sm px-3">
            <VoiceDock />
          </div>
        </div>
      ) : null}
      </div>
      <MobileTabs />
      <DesktopNotice />
    </div>
  );
}
