import { useEffect } from 'react';
import { holdToTalkEnabled, setPushToTalk } from '../../lib/voice';
import { useApp } from '../../lib/store';

/** Space bar hold-to-talk while a call is open and the person is not typing. */
export function PushToTalk() {
  const channelId = useApp((state) => state.voice.channelId);

  useEffect(() => {
    if (!channelId) return;
    const typing = (target: EventTarget | null) => {
      const node = target as HTMLElement | null;
      return Boolean(
        node &&
          (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.isContentEditable),
      );
    };
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat) return;
      if (!holdToTalkEnabled() || typing(event.target)) return;
      event.preventDefault();
      setPushToTalk(true);
    };
    const up = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return;
      setPushToTalk(false);
    };
    const blur = () => setPushToTalk(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      setPushToTalk(false);
    };
  }, [channelId]);

  return null;
}
