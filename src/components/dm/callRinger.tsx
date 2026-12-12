import { useEffect, useRef } from 'react';
import { dismissDmCall, toast, useApp } from '../../lib/store';
import { startRinging, stopRinging } from '../../lib/sounds';

/**
 * Rings for any call, not only the conversation on screen. The timer for a
 * missed call also lives here, so a call cannot ring forever in a hidden tab.
 */
export function CallRinger() {
  const calls = useApp((state) => state.dmCalls);
  const voice = useApp((state) => state.voice);
  const timers = useRef(new Map<string, number>());

  useEffect(() => {
    const live = Object.keys(calls).filter((dmId) => voice.channelId !== `dm:${dmId}`);
    if (live.length > 0) startRinging('incoming');
    else if (voice.connecting && voice.channelId?.startsWith('dm:')) startRinging('outgoing');
    else stopRinging();
    return () => stopRinging();
  }, [calls, voice.channelId, voice.connecting]);

  useEffect(() => {
    for (const [dmId, call] of Object.entries(calls)) {
      if (voice.channelId === `dm:${dmId}` || timers.current.has(dmId)) continue;
      const timer = window.setTimeout(() => {
        timers.current.delete(dmId);
        dismissDmCall(dmId);
        toast(`Missed call from ${call.displayName}.`, 'info');
      }, 45_000);
      timers.current.set(dmId, timer);
    }
    for (const [dmId, timer] of timers.current) {
      if (!calls[dmId]) {
        window.clearTimeout(timer);
        timers.current.delete(dmId);
      }
    }
  }, [calls, voice.channelId]);

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const timer of map.values()) window.clearTimeout(timer);
      map.clear();
    };
  }, []);

  return null;
}
