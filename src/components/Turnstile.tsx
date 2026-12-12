import { useEffect, useRef } from 'react';

type TurnstileApi = {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      theme?: 'light' | 'dark' | 'auto';
      callback?: (token: string) => void;
      'expired-callback'?: () => void;
      'error-callback'?: () => void;
    },
  ) => string;
  reset: (widgetId?: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

let scriptPromise: Promise<void> | null = null;

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve();
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Turnstile did not load.'));
    document.head.appendChild(script);
  }).catch((error) => {
    // A short network drop must not poison every later attempt on this page.
    scriptPromise = null;
    throw error;
  });
  return scriptPromise;
}

export function Turnstile({
  siteKey,
  onToken,
  onExpire,
}: {
  siteKey: string;
  onToken: (token: string) => void;
  onExpire: () => void;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadTurnstile()
      .then(() => {
        if (cancelled || !holder.current || !window.turnstile) return;
        widget.current = window.turnstile.render(holder.current, {
          sitekey: siteKey,
          theme: 'dark',
          callback: onToken,
          'expired-callback': onExpire,
          'error-callback': onExpire,
        });
      })
      .catch(() => onExpire());

    return () => {
      cancelled = true;
      if (widget.current && window.turnstile) {
        try {
          window.turnstile.reset(widget.current);
        } catch {
          /* the widget is already gone */
        }
      }
    };
  }, [siteKey, onToken, onExpire]);

  return <div ref={holder} className="flex min-h-[65px] justify-center" />;
}
