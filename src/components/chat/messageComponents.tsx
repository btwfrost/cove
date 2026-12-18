import { useState } from 'react';
import { api } from '../../lib/api';
import { toast } from '../../lib/store';
import type {
  MessageButton,
  MessageComponentRow,
  MessageSelect,
} from '../../lib/types';

const BUTTON_STYLES: Record<string, string> = {
  primary: 'bg-tide-500 text-white hover:bg-tide-400',
  secondary: 'bg-ink-600 text-[#dbdee1] hover:bg-ink-500',
  success: 'bg-emerald-600 text-white hover:bg-emerald-500',
  danger: 'bg-red-600 text-white hover:bg-red-500',
  link: 'text-tide-300 underline hover:text-tide-200',
};

function isSelect(component: MessageButton | MessageSelect): component is MessageSelect {
  return component.type === 'select';
}

function defaultPicks(components: MessageComponentRow[]): Record<string, string[]> {
  const picks: Record<string, string[]> = {};
  for (const row of components ?? []) {
    for (const component of row.components ?? []) {
      if (!isSelect(component)) continue;
      const defaults = component.options
        .filter((option) => option.default)
        .map((option) => option.value)
        .slice(0, component.maxValues);
      if (defaults.length) picks[component.customId] = defaults;
    }
  }
  return picks;
}

/** Buttons and selects attached to a bot message. A click sends one component
 *  interaction to the bot. The bot can reply with a new message or edit this one. */
export function MessageComponents({
  messageId,
  components,
}: {
  messageId: string;
  components: MessageComponentRow[];
}) {
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [picked, setPicked] = useState<Record<string, string[]>>(() => defaultPicks(components));
  const [sent, setSent] = useState<Record<string, boolean>>({});

  async function submit(customId: string, values: string[]) {
    if (busy[customId]) return;
    setBusy((state) => ({ ...state, [customId]: true }));
    try {
      await api.messageComponent(messageId, customId, values);
      setSent((state) => ({ ...state, [customId]: true }));
      window.setTimeout(
        () =>
          setSent((state) => {
            const next = { ...state };
            delete next[customId];
            return next;
          }),
        1500,
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'That component did not work.');
    } finally {
      setBusy((state) => {
        const next = { ...state };
        delete next[customId];
        return next;
      });
    }
  }

  if (!components?.length) return null;

  return (
    <div className="mt-1.5 flex flex-col gap-1.5" data-message-components>
      {components.map((row, rowIndex) => (
        <div key={rowIndex} className="flex flex-wrap items-center gap-1.5">
          {row.components.map((component) => {
            if (isSelect(component)) {
              const customId = component.customId;
              const selected = picked[customId] ?? [];
              const single = component.maxValues <= 1;
              return (
                <div key={customId} className="flex items-center gap-1.5">
                  <select
                    data-component-id={customId}
                    aria-label={component.placeholder ?? 'Select an option'}
                    disabled={component.disabled || Boolean(busy[customId])}
                    value={single ? (selected[0] ?? '') : selected}
                    multiple={!single}
                    onChange={(event) => {
                      if (single) {
                        const value = event.target.value;
                        setPicked((state) => ({ ...state, [customId]: [value] }));
                        void submit(customId, [value]);
                      } else {
                        const values = [...event.target.selectedOptions].map(
                          (option) => option.value,
                        );
                        setPicked((state) => ({ ...state, [customId]: values }));
                      }
                    }}
                    className="min-w-[10rem] rounded-md border border-ink-600 bg-ink-750 px-2 py-1.5 text-[13px] text-[#dbdee1] outline-none focus:border-tide-400 disabled:opacity-60"
                  >
                    <option value="" disabled>
                      {component.placeholder ?? 'Choose…'}
                    </option>
                    {component.options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  {!single ? (
                    <button
                      type="button"
                      disabled={component.disabled || Boolean(busy[customId])}
                      onClick={() => void submit(customId, selected)}
                      className="rounded-md bg-tide-500 px-2.5 py-1.5 text-[13px] font-medium text-white hover:bg-tide-400 disabled:opacity-60"
                    >
                      Send
                    </button>
                  ) : null}
                </div>
              );
            }
            if (component.style === 'link' && component.url) {
              return (
                <a
                  key={`${component.customId ?? component.label}:${rowIndex}`}
                  href={component.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className={`rounded-md px-3 py-1.5 text-[13px] font-medium ${BUTTON_STYLES.link}`}
                >
                  {component.label}
                </a>
              );
            }
            const customId = component.customId ?? component.label;
            return (
              <button
                key={`${customId}:${rowIndex}`}
                type="button"
                data-component-id={component.customId}
                disabled={component.disabled || Boolean(busy[component.customId ?? ''])}
                onClick={() => void submit(component.customId ?? '', [])}
                className={`rounded-md px-3 py-1.5 text-[13px] font-medium transition disabled:cursor-not-allowed disabled:opacity-60 ${
                  BUTTON_STYLES[component.style] ?? BUTTON_STYLES.secondary
                }`}
              >
                {busy[component.customId ?? ''] ? 'Sending…' : component.label}
              </button>
            );
          })}
          {row.components.some((component) => sent[component.customId ?? '']) ? (
            <span className="text-[11px] text-ink-400">Sent</span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
