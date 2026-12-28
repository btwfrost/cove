import { createRoot } from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { initSounds } from './lib/sounds';
import { applyAppearance } from './lib/appearanceSync';
import './styles.css';
import './vanguard.css';

// A restart after a web update adds a cache-busting query. Keep the address
// clean once the new build has loaded.
try {
  const address = new URL(window.location.href);
  if (address.searchParams.has('_update')) {
    address.searchParams.delete('_update');
    window.history.replaceState({}, '', `${address.pathname}${address.search}${address.hash}`);
  }
} catch {
  // Keep the address as it is.
}

// Paint the chosen theme before the first React frame.
applyAppearance();

// A click or a key press unlocks the small notification sounds.
initSounds();

const container = document.getElementById('root');
if (!container) throw new Error('Root element missing.');

// Repeat visits paint from the cache, then refresh. See public/sw.js.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // A new deploy installs a new worker. Do not reload under the reader: the
  // open page keeps working, and the next visit loads the new shell. The old
  // automatic reload could land in the middle of a direct message.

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
