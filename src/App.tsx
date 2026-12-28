import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import {
  closeModal,
  setActiveDm,
  incomingRequests,
  store,
  unreadCount,
  useApp,
} from './lib/store';
import { boot, consumeDmLink } from './lib/boot';
import { dmInviteCodeForPath, isOAuthPath, isStandalonePath, normalizePath, publicPageForPath } from './lib/routes';
import { stopSocket } from './lib/socket';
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
import { DmSidebar, DmView } from './components/direct';
import { LegalPage } from './components/legal';
import { ContactPage } from './components/contact';
import { StatusPage } from './components/status';
import { DonatePage, PlansPage, SupportPage } from './components/support';
import { ResetPage } from './components/reset';
import { CallRinger } from './components/dm/callRinger';
import { PushToTalk } from './components/layout/pushToTalk';
import { DmCallDock } from './components/dm/dmCallDock';
import { MobileTabs } from './components/layout/mobileTabs';
import { MemberPanel } from './components/layout/memberPanel';
import { Modals } from './components/modals';
import { Palette } from './components/Palette';
import { OnboardingGate } from './components/onboardingGate';
import { WelcomeScreen } from './components/welcomeScreen';
import { Toasts } from './components/Toasts';
import { InstallHint } from './components/installHint';
import { WebUpdateBar } from './components/webUpdateBar';
import { Logo } from './components/ui';
import {
  onShowDesktopUpdate,
  restartDesktopToUpdate,
  useDesktopUpdateReady,
  type DesktopUpdateNotice,
} from './lib/desktopVersion';
import { syncBackgroundFromUser } from './lib/appearanceSync';
import { armNotifyPrompt } from './lib/notify';

const DmInviteJoin = lazy(() =>
  import('./components/dm/dmInviteJoin').then((module) => ({ default: module.DmInviteJoin })),
);
const AdminPage = lazy(() =>
  import('./components/admin').then((module) => ({ default: module.AdminPage })),
);
const BotsPage = lazy(() =>
  import('./components/bots/BotsPage').then((module) => ({ default: module.BotsPage })),
);
const BotAuthorizePage = lazy(() =>
  import('./components/bots/BotAuthorizePage').then((module) => ({ default: module.BotAuthorizePage })),
);

export default function App() {
  const phase = useApp((state) => state.phase);
  const view = useApp((state) => state.view);
  const desktopUpdate = useDesktopUpdateReady();
  const [closedUpdate, setClosedUpdate] = useState('');
  const updateNotice = desktopUpdate?.latest === closedUpdate ? null : desktopUpdate;
  const closeUpdate = () => setClosedUpdate(desktopUpdate?.latest ?? '');
  // A manual "Check for updates" brings a dismissed ready bar back instead of
  // opening a second native dialog.
  useEffect(() => onShowDesktopUpdate(() => setClosedUpdate('')), []);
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
          (channel) =>
            (channel.type === 'text' || channel.type === 'forum') && unreadCount(state, channel.id) > 0,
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
    if (isStandalonePath(window.location.pathname)) return;
    document.title = unread > 0 ? `(${unread}) Cove` : 'Cove — voice that keeps up';
  }, [unread]);

  useEffect(() => {
    if (phase === 'loading') void boot();
    // Ask for browser notice permission on the first click after sign-in.
    if (phase === 'ready') armNotifyPrompt();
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
    const linked = consumeDmLink(here);
    if (linked && linked !== activeDmId) {
      setActiveDm(linked);
      return;
    }
    if (isStandalonePath(here)) return;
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
      const path = normalizePath(window.location.pathname);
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
  if (phase === 'offline')
    return <NoConnection onRetry={() => store.set({ phase: 'loading' })} />;

  const publicPage = publicPageForPath(window.location.pathname);
  if (publicPage === 'terms' || publicPage === 'privacy' || publicPage === 'rules') {
    return <LegalPage path={`/${publicPage}`} />;
  }
  if (publicPage === 'contact') return <ContactPage />;
  if (publicPage === 'status') return <StatusPage />;
  if (publicPage === 'donate') return <DonatePage />;
  if (publicPage === 'plans') return <PlansPage />;
  if (publicPage === 'support') {
    // A donation that started before this split returns to /support.
    return new URLSearchParams(window.location.search).has('donation') ? (
      <DonatePage />
    ) : (
      <SupportPage />
    );
  }
  if (publicPage === 'reset') return <ResetPage />;
  if (publicPage === 'admin') {
    return (
      <Suspense fallback={<Splash />}>
        <AdminPage />
      </Suspense>
    );
  }

  if (phase === 'anon')
    return (
      <div className="flex h-[100dvh] w-full flex-col overflow-hidden">
        <DesktopNotice notice={updateNotice} onClose={closeUpdate} />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <AuthScreen onDone={() => void boot()} />
        </div>
      </div>
    );
  if (publicPage === 'bots') {
    return (
      <Suspense fallback={<Splash />}>
        <BotsPage />
      </Suspense>
    );
  }
  if (isOAuthPath(window.location.pathname)) {
    return (
      <Suspense fallback={<Splash />}>
        <BotAuthorizePage />
      </Suspense>
    );
  }

  const dmInviteCode = dmInviteCodeForPath(window.location.pathname);
  if (dmInviteCode) {
    return (
      <Suspense fallback={<Splash />}>
        <DmInviteJoin code={dmInviteCode} />
      </Suspense>
    );
  }

  return (
    <>
      <Workspace desktopUpdate={updateNotice} onCloseUpdate={closeUpdate} />
      <CallRinger />
      <PushToTalk />
      <DmCallDock />
      <VoicePictures />
      <WelcomeScreen />
      <OnboardingGate />
      <Modals />
      <InstallHint />
      <Toasts />
      {paletteOpen ? <Palette onClose={() => setPaletteOpen(false)} /> : null}
    </>
  );
}

function Splash() {
  return (
    <div data-splash className="flex h-[100dvh] w-full flex-col items-center justify-center gap-5 bg-ink-900">
      <div className="animate-pulse">
        <Logo size={64} />
      </div>
      <p className="font-display text-sm tracking-[0.2em] text-slate-600">COVE</p>
      <span className="font-display text-[10px] font-semibold uppercase tracking-[0.34em] text-cyan-300/70">
        Secure link · Standby
      </span>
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

/** The one update bar when the desktop updater has a new build ready on disk. */
function DesktopNotice({
  notice,
  onClose,
}: {
  notice: DesktopUpdateNotice;
  onClose: () => void;
}) {
  if (!notice) return null;

  return (
    <div
      role="status"
      data-desktop-update-bar
      className="relative z-[80] flex shrink-0 items-center gap-2 border-b border-tide-400/35 bg-ink-850/98 px-3 py-2 text-tide-100 shadow-[0_10px_30px_-18px_rgba(0,0,0,0.9)]"
    >
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[3px] border border-tide-400/40 bg-tide-400/10 text-tide-300">
        <RefreshCw size={13} className="shrink-0" />
      </span>
      <p className="min-w-0 flex-1 text-xs leading-snug">
        <span className="font-semibold">Update Cove.</span>{' '}
        This build is {notice.current}. {notice.latest} is ready. Restart to use it. No download
        needed.
      </p>
      <button
        type="button"
        data-desktop-update-restart
        onClick={() => void restartDesktopToUpdate()}
        className="shrink-0 rounded-[3px] bg-tide-400 px-2.5 py-1 text-xs font-semibold text-[#08111b] hover:bg-tide-300"
      >
        Restart
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close update notice"
        className="shrink-0 rounded-[3px] p-1 text-tide-100/70 hover:bg-white/10 hover:text-white"
      >
        <X size={14} />
      </button>
    </div>
  );
}

function Workspace({
  desktopUpdate,
  onCloseUpdate,
}: {
  desktopUpdate: DesktopUpdateNotice;
  onCloseUpdate: () => void;
}) {
  const mobile = useApp((state) => state.mobile);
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
    <div data-workspace className="fixed inset-0 flex w-full flex-col overflow-hidden pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)] text-slate-200">
      {desktopUpdate ? (
        <DesktopNotice notice={desktopUpdate} onClose={onCloseUpdate} />
      ) : (
        <WebUpdateBar />
      )}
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
        {view === 'guild' ? <MemberPanel /> : null}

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
    </div>
  );
}
