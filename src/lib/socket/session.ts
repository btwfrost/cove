// Server state resync shared by socket reconnect and guild join events.
import { api } from '../api';
import { applyBootstrap, store } from '../store';
import type { Bootstrap } from '../types';

export async function resync() {
  try {
    const data: Bootstrap = await api.bootstrap();
    applyBootstrap(data);
    const active = store.get().activeChannelId;
    if (active) {
      const { loadMessages } = await import('../chat');
      await loadMessages(active, true);
    }
  } catch {
    /* the next socket open retries */
  }
}
