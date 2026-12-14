import type { ReactNode } from 'react';
import { Fragment, useMemo } from 'react';
import { emojiIndex } from './emoji';
import { useApp } from './store';
import type { GuildEmoji } from './types';

const TOKEN =
  /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|~~[^~\n]+~~|`[^`\n]+`|https?:\/\/[^\s<>"']+|@[a-zA-Z0-9_.]{2,20}|#[a-z0-9_-]{1,24}|:[a-z0-9_]{2,24}:)/g;

function safeLink(raw: string) {
  return /^https?:\/\//i.test(raw) ? raw : undefined;
}

function renderToken(
  token: string,
  key: string,
  onMention?: (name: string) => void,
  known?: ReadonlySet<string>,
  emojis?: ReadonlyMap<string, GuildEmoji>,
): ReactNode {
  if (token.length > 2 && token.startsWith(':') && token.endsWith(':')) {
    const found = emojis?.get(token.slice(1, -1));
    // A server emoji is a picture in the line. A name no server knows stays
    // the text the person typed, so a half-written :face is not lost.
    if (!found) return <Fragment key={key}>{token}</Fragment>;
    return (
      <img
        key={key}
        src={found.url}
        alt={token}
        title={token}
        draggable={false}
        loading="lazy"
        className="inline-block h-[1.3em] w-[1.3em] rounded-[4px] object-contain align-[-0.28em]"
      />
    );
  }
  if (token.startsWith('**') && token.endsWith('**')) {
    return (
      <strong key={key} className="font-semibold text-slate-100">
        {token.slice(2, -2)}
      </strong>
    );
  }
  if (token.startsWith('~~') && token.endsWith('~~')) {
    return (
      <span key={key} className="text-slate-400 line-through">
        {token.slice(2, -2)}
      </span>
    );
  }
  if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
    return (
      <em key={key} className="italic">
        {token.slice(1, -1)}
      </em>
    );
  }
  if (token.startsWith('`') && token.endsWith('`')) {
    return (
      <code
        key={key}
        className="rounded bg-ink-700 px-1.5 py-0.5 font-mono text-[0.85em] text-tide-300"
      >
        {token.slice(1, -1)}
      </code>
    );
  }
  if (token.startsWith('http')) {
    return (
      <a
        key={key}
        href={safeLink(token)}
        target="_blank"
        rel="noreferrer noopener"
        className="text-tide-300 underline decoration-tide-500/40 underline-offset-2 hover:decoration-tide-300"
      >
        {token}
      </a>
    );
  }
  if (token.startsWith('@')) {
    // Only a real role or member lights up. A made-up name stays plain text.
    const name = token.slice(1).toLowerCase();
    if (!known || !known.has(name)) return <Fragment key={key}>{token}</Fragment>;
    return (
      <button
        key={key}
        type="button"
        onClick={() => onMention?.(token.slice(1))}
        className="rounded bg-tide-500/15 px-1 font-medium text-tide-300 hover:bg-tide-500/25"
      >
        {token}
      </button>
    );
  }
  if (token.startsWith('#')) {
    return (
      <span key={key} className="rounded bg-ink-650 px-1 font-medium text-slate-200">
        {token}
      </span>
    );
  }
  return <Fragment key={key}>{token}</Fragment>;
}

function inline(
  text: string,
  keyPrefix: string,
  onMention?: (name: string) => void,
  known?: ReadonlySet<string>,
  emojis?: ReadonlyMap<string, GuildEmoji>,
) {
  const parts = text.split(TOKEN);
  return parts.map((part, index) => {
    if (!part) return null;
    if (index % 2 === 0) return <Fragment key={`${keyPrefix}-t${index}`}>{part}</Fragment>;
    return renderToken(part, `${keyPrefix}-k${index}`, onMention, known, emojis);
  });
}

export function MessageText({
  content,
  onMention,
  known,
  guildId,
}: {
  content: string;
  onMention?: (name: string) => void;
  /** Lowercase role names and member names. Anything else is plain text. */
  known?: ReadonlySet<string>;
  /** The server whose emoji this message may use. Omitted in a DM. */
  guildId?: string;
}) {
  // A name resolves inside its own server, so server A cannot show server B's
  // picture for the same word. A doc-level cache keeps the lookup cheap.
  const guilds = useApp((state) => state.guilds);
  const emojis = useMemo(() => emojiIndex(guilds, guildId), [guilds, guildId]);
  const chunks = content.split(/```/);
  const blocks: ReactNode[] = [];

  chunks.forEach((chunk, index) => {
    if (index % 2 === 1) {
      const trimmed = chunk.replace(/^[a-zA-Z0-9]*\n/, '');
      blocks.push(
        <pre
          key={`code-${index}`}
          className="mt-1.5 overflow-x-auto rounded-lg border border-ink-650 bg-ink-900/80 p-3 font-mono text-[0.82rem] leading-relaxed text-slate-200"
        >
          <code>{trimmed.replace(/\n$/, '')}</code>
        </pre>,
      );
      return;
    }
    const lines = chunk.split('\n');
    lines.forEach((line, lineIndex) => {
      if (!line) {
        blocks.push(<div key={`space-${index}-${lineIndex}`} className="h-2" />);
        return;
      }
      blocks.push(
        <div key={`line-${index}-${lineIndex}`} className="whitespace-pre-wrap break-words">
          {inline(line, `${index}-${lineIndex}`, onMention, known, emojis)}
        </div>,
      );
    });
  });

  return <div className="text-[0.94rem] leading-[1.45] text-slate-300">{blocks}</div>;
}

export function plainPreview(content: string, limit = 90) {
  const flat = content
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}
