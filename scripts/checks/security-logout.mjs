// Sign-out checks: the token stops working and an open socket closes.
import WebSocket from 'ws';

export async function checkLogout({ base, port, call, check, outsider }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { Cookie: outsider, Origin: base },
  });
  const wsReady = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 2500);
    ws.on('message', (raw) => {
      try {
        if (JSON.parse(String(raw)).type === 'ready') {
          clearTimeout(timer);
          resolve(true);
        }
      } catch {
        /* ignore non-JSON */
      }
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  const wsClose = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(0), 2500);
    ws.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve(-1);
    });
  });
  await call('POST', '/api/auth/logout', { cookie: outsider });
  const closeCode = await wsClose;
  const afterLogout = await call('GET', '/api/bootstrap', { cookie: outsider });
  check('a token stops working after sign-out', afterLogout.status === 401, `got ${afterLogout.status}`);
  check('sign-out closes the open socket', wsReady && closeCode === 4401, `ready ${wsReady} close ${closeCode}`);
}
