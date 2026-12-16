import { api } from '../api';
import { normalizeServerLayout } from '../serverLayout';
import type { ServerLayout } from '../types';
import { store } from './core';
import { toast } from './ui';

let layoutSaving = false;
let layoutPending: ServerLayout | null = null;

async function flushServerLayout() {
  if (layoutSaving) return;
  layoutSaving = true;
  try {
    while (layoutPending) {
      const target = layoutPending;
      layoutPending = null;
      try {
        await api.saveServerLayout(target);
      } catch (error) {
        toast(
          error instanceof Error ? error.message : 'Could not save your server layout.',
          'error',
        );
      }
    }
  } finally {
    layoutSaving = false;
  }
}

/** Save the rail order and folders at once; one request runs at a time. */
export function updateServerLayout(layout: ServerLayout) {
  const next = normalizeServerLayout(layout, store.get().guilds);
  store.set({ serverLayout: next });
  layoutPending = next;
  void flushServerLayout();
}
