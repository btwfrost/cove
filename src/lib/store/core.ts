import { useRef, useSyncExternalStore } from 'react';
import { initialState, type State } from './state';

type Listener = () => void;

function createStore() {
  let state: State = initialState;
  const listeners = new Set<Listener>();

  return {
    get: () => state,
    set(patch: Partial<State> | ((current: State) => Partial<State>)) {
      const next = typeof patch === 'function' ? patch(state) : patch;
      state = { ...state, ...next };
      for (const listener of listeners) listener();
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const store = createStore();

export function useApp<T>(selector: (state: State) => T): T {
  // The value is cached per state object: selectors that build a fresh array
  // (for example `?? []`) would otherwise make React re-render forever.
  const cache = useRef<{ state: State | null; value: T }>({ state: null, value: undefined as T });

  const getSnapshot = () => {
    const current = store.get();
    if (cache.current.state === current) return cache.current.value;
    const value = selector(current);
    cache.current = { state: current, value };
    return value;
  };

  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
