import type { ModalState, Toast } from '../types';
import { store } from './core';

/** Keeps the bookmark on a row in step with the server answer. */
export function setSavedLocal(messageId: string, saved: boolean) {
  store.set((state) => {
    const next = { ...state.savedIds };
    if (saved) next[messageId] = true;
    else delete next[messageId];
    return { savedIds: next };
  });
}

export function isSavedLocal(messageId: string) {
  return Boolean(store.get().savedIds[messageId]);
}

export function toast(text: string, tone: Toast['tone'] = 'info') {
  // A busy moment can make the same call fail three times at once. One note is
  // enough; the second and third would only cover the screen.
  const shown = store.get().toasts;
  if (shown.some((one) => one.text === text)) return;
  const item: Toast = { id: crypto.randomUUID(), text, tone };
  store.set((state) => ({ toasts: [...state.toasts, item] }));
  setTimeout(() => {
    store.set((state) => ({ toasts: state.toasts.filter((t) => t.id !== item.id) }));
  }, 4200);
}

export function openModal(modal: ModalState) {
  store.set({ modal });
}

export function closeModal() {
  store.set({ modal: { kind: 'none' } });
}
