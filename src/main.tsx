import { createRoot } from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { initSounds } from './lib/sounds';
import './styles.css';

// A click or a key press unlocks the small notification sounds.
initSounds();

const container = document.getElementById('root');
if (!container) throw new Error('Root element missing.');

// Repeat visits paint from the cache, then refresh. See public/sw.js.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // A first visit installs the worker and takes control. That is not an update,
  // so it must not reload the page: a double load on the first visit looked
  // like a bug. Only a new worker replacing an old one refreshes the tab.
  const hadController = Boolean(navigator.serviceWorker.controller);

  // A new deploy installs a new worker. When it takes over, refresh this tab
  // once so nobody keeps an old shell, unless the person is in the middle of
  // writing something.
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const field = document.activeElement;
    const writing =
      field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
        ? field.value.trim().length > 0
        : false;
    if (writing || !hadController) return;
    const key = 'cove.build.refresh';
    if (sessionStorage.getItem(key) === '1') return;
    sessionStorage.setItem(key, '1');
    window.setTimeout(() => window.location.reload(), 900);
  });

  window.addEventListener('load', () => {
    void (async () => {
      // Cloudflare caches .js for four hours, so the worker is served from a
      // path without an extension. The old /sw.js is retired for good here.
      try {
        const existing = await navigator.serviceWorker.getRegistrations();
        await Promise.all(
          existing
            .filter((one) => one.active?.scriptURL.endsWith('/sw.js'))
            .map((one) => one.unregister()),
        );
      } catch {
        // A failed cleanup is not worth a broken page.
      }
      try {
        const registration = await navigator.serviceWorker.register('/service-worker', {
          updateViaCache: 'none',
          scope: '/',
        });
        await registration.update();
      } catch {
        // Offline or blocked: the page still works without a worker.
      }
    })();
  });
}

createRoot(container).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
