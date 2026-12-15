import type { ReactNode } from 'react';
import { Fragment, useMemo, useState } from 'react';
import { emojiIndex } from './emoji';
import { useApp } from './store';
import type { GuildEmoji } from './types';
import { splitLink } from './textRules';

const TOKEN =
  /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|~~[^~\n]+~~|\|\|[^|\n]+\|\||__[^_\n]+__|`[^`\n]+`|\[[^\]\n]{1,120}\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>"']+|@[a-zA-Z0-9_.]{2,20}|#[a-z0-9_-]{1,24}|:[a-z0-9_]{2,24}:)/g;

/** Discord-style spoiler: hidden until clicked, then click again to hide. */
function Spoiler({ text }: { text: string }) {
  const [shown, setShown] = useState(false);
  const toggle = () => setShown((value) => !value);
  return (
    <span
      role="button"
      tabIndex={0}
      aria-expanded={shown}
      aria-label={shown ? 'Hide spoiler' : 'Show spoiler'}
      title={shown ? 'Hide spoiler' : 'Show spoiler'}
      onClick={toggle}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          toggle();
        }
      }}
      className={
        shown
          ? 'rounded bg-ink-900 px-1 text-[#dbdee1]'
          : 'cursor-pointer select-none rounded bg-[#111214] px-1 text-transparent hover:bg-ink-700'
      }
    >
      {text}
    </span>
  );
}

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
  // [label](https://address) renders the label as the link text.
  const masked = token.match(/^\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)]+)\)$/);
  if (masked) {
    const href = safeLink(masked[2] ?? '');
    if (!href) return <Fragment key={key}>{masked[1] ?? token}</Fragment>;
    return (
      <a
        key={key}
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        className="text-[#00a8fc] hover:underline"
      >
        {masked[1] ?? token}
      </a>
    );
  }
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
      <strong key={key} className="font-bold text-inherit">
        {token.slice(2, -2)}
      </strong>
    );
  }
  if (token.startsWith('~~') && token.endsWith('~~')) {
    return (
      <span key={key} className="text-ink-400 line-through">
        {token.slice(2, -2)}
      </span>
    );
  }
  if (token.startsWith('||') && token.endsWith('||')) {
    return <Spoiler key={key} text={token.slice(2, -2)} />;
  }
  if (token.startsWith('__') && token.endsWith('__')) {
    return (
      <span key={key} className="underline">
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
        className="rounded bg-ink-900 px-1 py-0.5 font-mono text-[0.85em] text-[#dbdee1]"
      >
        {token.slice(1, -1)}
      </code>
    );
  }
  if (token.startsWith('http')) {
    const { href, trail } = splitLink(token);
    return (
      <Fragment key={key}>
        <a
          href={safeLink(href)}
          target="_blank"
          rel="noreferrer noopener"
          className="text-[#00a8fc] hover:underline"
        >
          {href}
        </a>
        {trail}
      </Fragment>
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
        className="rounded bg-tide-500/30 px-[2px] font-medium text-tide-100 transition hover:bg-tide-400 hover:text-white"
      >
        {token}
      </button>
    );
  }
  if (token.startsWith('#')) {
    return (
      <span key={key} className="rounded bg-tide-500/20 px-1 font-medium text-tide-100 transition hover:bg-tide-400 hover:text-white">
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
          className="mt-1.5 overflow-x-auto rounded-lg border border-ink-900 bg-ink-900 px-4 py-2 font-mono text-[0.85rem] leading-[1.3] text-[#dbdee1]"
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
      const key = `${index}-${lineIndex}`;
      const heading = line.match(/^(#{1,3})\s+(.+)$/);
      if (heading) {
        const level = (heading[1] ?? '#').length;
        const style =
          level === 1
            ? 'text-[1.45rem] leading-[1.8rem] font-bold'
            : level === 2
              ? 'text-[1.25rem] leading-[1.6rem] font-bold'
              : 'text-[1.08rem] leading-[1.4rem] font-semibold';
        blocks.push(
          <div
            key={`line-${key}`}
            className={`whitespace-pre-wrap break-words text-[#f2f3f5] ${style}`}
          >
            {inline(heading[2] ?? '', key, onMention, known, emojis)}
          </div>,
        );
        return;
      }
      const quote = line.match(/^>\s?(.*)$/);
      if (quote) {
        blocks.push(
          <blockquote
            key={`line-${key}`}
            className="my-0.5 whitespace-pre-wrap break-words border-l-4 border-ink-500 py-0.5 pl-3 text-[#dbdee1]"
          >
            {inline(quote[1] || ' ', key, onMention, known, emojis)}
          </blockquote>,
        );
        return;
      }
      const bullet = line.match(/^[-*]\s+(.+)$/);
      if (bullet) {
        blocks.push(
          <div
            key={`line-${key}`}
            className="flex gap-2 whitespace-pre-wrap break-words"
          >
            <span className="text-ink-400">•</span>
            <span className="min-w-0 flex-1">
              {inline(bullet[1] ?? '', key, onMention, known, emojis)}
            </span>
          </div>,
        );
        return;
      }
      blocks.push(
        <div key={`line-${key}`} className="whitespace-pre-wrap break-words">
          {inline(line, key, onMention, known, emojis)}
        </div>,
      );
    });
  });

  return <div className="text-[1rem] leading-[1.375rem] text-[#dbdee1]">{blocks}</div>;
}

export function plainPreview(content: string, limit = 90) {
  const flat = content
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}
