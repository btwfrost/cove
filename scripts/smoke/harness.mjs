/**
 * Shared smoke-check helpers: result tracking, HTTP and WebSocket clients,
 * event waits and media uploads.
 */
import WebSocket from 'ws';

function createCheck() {
  const checks = [];
  function check(name, condition, extra = '') {
    checks.push({ name, ok: Boolean(condition), extra });
    console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${condition || !extra ? '' : ` — ${extra}`}`);
  }
  return { checks, check };
}

async function waitForHealth(base, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return true;
    } catch {
      /* server still starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

function makeClientClass(base, port) {
  return class Client {
    constructor(label) {
      this.label = label;
      this.cookie = '';
    }

    async request(method, path, body) {
      const res = await fetch(`${base}/api${path}`, {
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(this.cookie ? { cookie: this.cookie } : {}),
          ...(method !== 'GET' && method !== 'HEAD' ? { origin: base } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) this.cookie = setCookie.split(';')[0];
      const text = await res.text();
      const data = text ? JSON.parse(text) : null;
      return { status: res.status, data };
    }

    connect() {
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: { cookie: this.cookie },
        });
        this.events = [];
        ws.on('message', (raw) => this.events.push(JSON.parse(String(raw))));
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
      });
    }

    async wait(type, timeout = 2500) {
      const started = Date.now();
      while (Date.now() - started < timeout) {
        const found = this.events.find((event) => event.type === type);
        if (found) {
          this.events = this.events.filter((event) => event !== found);
          return found;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return null;
    }

    /** Waits until `first` arrives before `second`, and returns both in order. */
    async waitOrdered(first, second, timeout = 3000) {
      const started = Date.now();
      while (Date.now() - started < timeout) {
        const i = this.events.findIndex((event) => event.type === first);
        const j = this.events.findIndex((event) => event.type === second);
        if (i >= 0 && j > i) {
          const pair = [this.events[i], this.events[j]];
          this.events = this.events.slice(j + 1);
          return pair;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return null;
    }
  };
}

/** Waits for an event that also matches, so an old queued event cannot answer for a new one. */
async function waitForEvent(client, type, match, timeout = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const event = await client.wait(type, 120);
    if (event && match(event)) return event;
  }
  return null;
}

function createUpload(base) {
  return async function upload(client, kind, bytes, type, name) {
    const query = new URLSearchParams({ kind, ...(name ? { name } : {}) });
    const res = await fetch(`${base}/api/media?${query}`, {
      method: 'POST',
      headers: { 'content-type': type, ...(client.cookie ? { cookie: client.cookie } : {}) },
      body: bytes,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data };
  };
}

export { createCheck, waitForHealth, makeClientClass, waitForEvent, createUpload };
