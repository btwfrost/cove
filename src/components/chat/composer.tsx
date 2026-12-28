import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Reply, Send, X } from 'lucide-react';
import { api } from '../../lib/api';
import { useDraft } from '../../lib/drafts';
import { guildById, useApp } from '../../lib/store';
import type { BotCommand, BotCommandChoice } from '../../lib/types';
import { sendGif, sendMessage, type ReplyTarget } from '../../lib/chat';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { PollComposer } from './pollComposer';
import { MobileToolsMenu, PollTool, ScheduleTool } from './composerTools';
import { AttachmentChips, DropOverlay, EmojiButton, GifButton } from './composerBits';
import { StickerButton } from './stickerPicker';
import { MentionMenu, type MentionPerson } from './mentionMenu';
import { useAttachments } from './useAttachments';
import { useMentionBox } from './useMentionBox';

const NO_TYPERS: { userId: string; displayName: string; until: number }[] = [];

/** The event another part of the app sends to put "@name " in the message box. */
export type MentionDetail = { name: string };

export function Composer({
  channelId,
  channelName,
  replyTo,
  onCancelReply,
  canPoll,
}: {
  channelId: string;
  channelName: string;
  replyTo: ReplyTarget | null;
  onCancelReply: () => void;
  canPoll: boolean;
}) {
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [gifOpen, setGifOpen] = useState(false);
  const [pollOpen, setPollOpen] = useState(false);
  const [commands, setCommands] = useState<BotCommand[]>([]);
  const [autoChoices, setAutoChoices] = useState<BotCommandChoice[]>([]);
  const fetchedCommandsFor = useRef<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const typingAt = useRef(0);
  const narrow = useMediaQuery('(max-width: 359px)');
  const guild = useApp((state) => guildById(state, state.activeGuildId));
  const members = useMemo(() => guild?.members ?? [], [guild]);
  const me = useApp((state) => state.user);
  const people = useMemo<MentionPerson[]>(
    () =>
      members.map((member) => ({
        id: member.id,
        username: member.username,
        displayName: member.displayName,
        isBot: member.isBot,
      })),
    [members],
  );
  const { media, setMedia, uploading, dragging, fileRef, attachMany, dragHandlers } =
    useAttachments(me?.plan, () => textareaRef.current?.focus());
  const {
    suggestions,
    mentionIndex,
    pickMention,
    updateMention,
    clearMention,
    mentionKeyDown,
  } = useMentionBox({
    people,
    textareaRef,
    value,
    setValue,
    onPicked: autoGrow,
  });

  const commandQuery = /^\/([a-z0-9_-]*)$/.exec(value)?.[1] ?? null;
  const commandChannel = Boolean(
    guild?.channels.some((channel) => channel.id === channelId && channel.type === 'text'),
  );

  const matchingCommands =
    commandQuery === null
      ? []
      : commands.filter((command) => command.name.startsWith(commandQuery)).slice(0, 8);

  // After "/name " the next word fills one command option. Static choices show
  // at once; an autocomplete option asks the bot for suggestions.
  const slashParts = /^\/([a-z0-9_-]{1,32}) ([\s\S]*)$/.exec(value);
  const slashName = slashParts?.[1] ?? null;
  const slashTokens = (slashParts?.[2] ?? '').split(' ');
  const slashOptionIndex = slashTokens.length - 1;
  const slashQuery = slashTokens[slashOptionIndex] ?? '';
  const slashCommand = slashName ? commands.find((command) => command.name === slashName) : undefined;
  const slashOption = slashCommand?.options?.[slashOptionIndex] ?? null;
  const choiceSuggestions = !slashOption
    ? []
    : slashOption.choices?.length
      ? slashOption.choices
          .filter(
            (choice) =>
              String(choice.name).toLowerCase().includes(slashQuery.toLowerCase()) ||
              String(choice.value).toLowerCase().includes(slashQuery.toLowerCase()),
          )
          .slice(0, 8)
      : slashOption.autocomplete
        ? autoChoices.slice(0, 8)
        : [];

  useEffect(() => {
    if (!slashOption?.autocomplete || !slashName) {
      setAutoChoices([]);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      api
        .commandAutocomplete(channelId, slashName, slashOption.name, slashQuery)
        .then(({ choices }) => {
          if (alive) setAutoChoices(choices);
        })
        .catch(() => {
          if (alive) setAutoChoices([]);
        });
    }, 150);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [channelId, slashName, slashOption?.name, slashOption?.autocomplete, slashQuery]);

  useEffect(() => {
    if (
      commandQuery === null ||
      !commandChannel ||
      fetchedCommandsFor.current === channelId
    ) {
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      api
        .channelCommands(channelId)
        .then(({ commands: list }) => {
          if (!alive) return;
          fetchedCommandsFor.current = channelId;
          setCommands(list);
        })
        .catch(() => undefined);
    }, 100);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [channelId, commandQuery, commandChannel]);

  function pickChoice(choice: BotCommandChoice) {
    if (!slashName) return;
    const before = slashTokens.slice(0, slashOptionIndex).filter((token) => token.length > 0);
    const next = `/${slashName} ${before.length ? `${before.join(' ')} ` : ''}${choice.value} `;
    setValue(next);
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(next.length, next.length);
      autoGrow();
    });
  }

  function pickCommand(name: string) {
    const next = `/${name} `;
    setValue(next);
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(next.length, next.length);
      autoGrow();
    });
  }

  useEffect(() => {
    setValue('');
    setMedia([]);
    setEmojiOpen(false);
    setGifOpen(false);
    setPollOpen(false);
    setCommands([]);
    fetchedCommandsFor.current = null;
    clearMention();
    // A phone must not open the keyboard just because a channel was picked.
    // A mouse or trackpad still gets the caret, as before.
    if (!window.matchMedia('(pointer: coarse)').matches) textareaRef.current?.focus();
  }, [channelId]);

  const draft = useDraft(`channel:${channelId}`, value, setValue);

  useEffect(() => {
    function onClear(event: Event) {
      const detail = (event as CustomEvent<{ scope?: string; targetId?: string }>).detail;
      if (detail?.scope !== 'channel' || detail.targetId !== channelId) return;
      draft.clear();
      setMedia([]);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    }
    window.addEventListener('cove:clear-composer', onClear);
    return () => window.removeEventListener('cove:clear-composer', onClear);
  }, [channelId, draft.clear]);

  useEffect(() => {
    if (replyTo) textareaRef.current?.focus();
  }, [replyTo]);

  useEffect(() => {
    if (!canPoll) setPollOpen(false);
  }, [canPoll]);

  function autoGrow() {
    const node = textareaRef.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }

  /** Puts text where the caret is, keeping the draft and the focus. */
  function insert(text: string) {
    const node = textareaRef.current;
    const start = node?.selectionStart ?? value.length;
    const end = node?.selectionEnd ?? start;
    const next = `${value.slice(0, start)}${text}${value.slice(end)}`;
    setValue(next);
    requestAnimationFrame(() => {
      if (!node) return;
      node.focus();
      const caret = start + text.length;
      node.setSelectionRange(caret, caret);
      autoGrow();
    });
  }

  // A mention from the member menu lands at the caret and keeps the draft.
  useEffect(() => {
    function onMention(event: Event) {
      const name = (event as CustomEvent<MentionDetail>).detail?.name?.trim().replace(/^@+/, '');
      if (!name) return;
      const node = textareaRef.current;
      if (!node) return;
      const start = node.selectionStart ?? node.value.length;
      const end = node.selectionEnd ?? start;
      const needsSpace = start > 0 && !/\s/.test(node.value[start - 1] ?? '');
      const inserted = `${needsSpace ? ' ' : ''}@${name} `;
      const next = `${node.value.slice(0, start)}${inserted}${node.value.slice(end)}`;
      setValue(next);
      clearMention();
      requestAnimationFrame(() => {
        node.focus();
        const caret = start + inserted.length;
        node.setSelectionRange(caret, caret);
        autoGrow();
      });
    }
    window.addEventListener('cove:mention', onMention);
    return () => window.removeEventListener('cove:mention', onMention);
  }, []);

  async function submit() {
    const content = value.trim();
    if ((!content && media.length === 0) || sending) return;
    setSending(true);
    // The draft goes only when the server took it. A refused send keeps the
    // words, the files and the reply target, so nothing is picked again.
    const sent = await sendMessage(channelId, content, replyTo ?? undefined, media);
    if (sent) {
      draft.clear();
      setMedia([]);
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
      onCancelReply();
    }
    setSending(false);
    textareaRef.current?.focus();
  }

  function togglePoll() {
    setPollOpen((open) => !open);
    setGifOpen(false);
    setEmojiOpen(false);
  }

  return (
    <div
      data-composer
      className="relative shrink-0 px-1.5 pb-3 pt-1 sm:px-4 sm:pb-6"
      {...dragHandlers}
    >
      <DropOverlay active={dragging} />
      {slashOption && choiceSuggestions.length > 0 ? (
        <div
          role="listbox"
          aria-label="Command choices"
          className="absolute bottom-full left-4 z-20 mb-1 w-[min(28rem,calc(100%-2rem))] overflow-hidden rounded-lg border border-ink-700 bg-ink-800 shadow-panel"
        >
          {choiceSuggestions.map((choice) => (
            <button
              key={`${choice.name}:${choice.value}`}
              type="button"
              role="option"
              aria-selected={false}
              onClick={() => pickChoice(choice)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition hover:bg-ink-700"
            >
              <span className="min-w-0 flex-1 truncate text-[#dbdee1]">{choice.name}</span>
              <span className="shrink-0 text-[10px] text-ink-400">{String(choice.value)}</span>
            </button>
          ))}
        </div>
      ) : null}
      {commandQuery !== null && matchingCommands.length > 0 ? (
        <div
          role="listbox"
          aria-label="Bot commands"
          className="absolute bottom-full left-4 z-20 mb-1 w-[min(28rem,calc(100%-2rem))] overflow-hidden rounded-lg border border-ink-700 bg-ink-800 shadow-panel"
        >
          {matchingCommands.map((command) => (
            <button
              key={`${command.botId}:${command.name}`}
              type="button"
              role="option"
              aria-selected={false}
              onClick={() => pickCommand(command.name)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition hover:bg-ink-700"
            >
              <span className="shrink-0 font-semibold text-tide-300">/{command.name}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-slate-400">
                {command.description}
              </span>
              <span className="shrink-0 text-[10px] text-ink-400">@{command.botUsername}</span>
            </button>
          ))}
        </div>
      ) : null}
      {suggestions.length > 0 ? (
        <MentionMenu people={suggestions} active={mentionIndex} onPick={pickMention} />
      ) : null}
      <TypingIndicator channelId={channelId} />
      {pollOpen && canPoll ? (
        <PollComposer channelId={channelId} onClose={() => setPollOpen(false)} />
      ) : null}
      {replyTo ? (
        <div className="mb-1.5 flex items-center gap-2 rounded-t-lg bg-ink-750/80 px-4 py-2 text-[13px] text-ink-400">
          <Reply size={14} className="shrink-0 -scale-x-100 text-ink-400" />
          <span className="shrink-0 font-medium text-[#dbdee1]">
            Replying to {replyTo.authorName}
          </span>
          <span className="truncate">{replyTo.content}</span>
          <button
            type="button"
            onClick={onCancelReply}
            title="Cancel reply"
            aria-label="Cancel reply"
            className="ml-auto shrink-0 rounded p-0.5 text-ink-400 transition hover:text-white"
          >
            <X size={14} />
          </button>
        </div>
      ) : null}
      <AttachmentChips
        media={media}
        uploading={uploading}
        onRemove={(index) => setMedia((current) => current.filter((_, i) => i !== index))}
      />
      <div data-composer-bar className="flex items-end gap-1 rounded-lg bg-ink-750 px-2.5 py-1.5 sm:gap-2 sm:px-4">
        <input
          ref={fileRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => void attachMany(event.target.files ?? [])}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title="Send pictures, videos or files"
          aria-label="Send pictures, videos or files"
          className="mb-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-400 transition hover:bg-ink-650 hover:text-white disabled:opacity-50"
        >
          <Plus size={22} />
        </button>
        <textarea
          ref={textareaRef}
          value={value}
          rows={1}
          onChange={(event) => {
            setValue(event.target.value);
            updateMention(event.target);
            autoGrow();
            const time = Date.now();
            if (time - typingAt.current > 3500) {
              typingAt.current = time;
              void api.typing(channelId).catch(() => undefined);
            }
          }}
          onBlur={() => window.setTimeout(() => clearMention(), 120)}
          onKeyDown={(event) => {
            if (
              commandQuery !== null &&
              matchingCommands.length > 0 &&
              (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey))
            ) {
              event.preventDefault();
              pickCommand(matchingCommands[0].name);
              return;
            }
            if (
              slashOption &&
              choiceSuggestions.length > 0 &&
              (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey))
            ) {
              event.preventDefault();
              pickChoice(choiceSuggestions[0]);
              return;
            }
            if (mentionKeyDown(event)) return;
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
          placeholder={narrow ? 'Message' : `Message #${channelName}`}
          maxLength={4000}
          className="max-h-[200px] min-h-[24px] flex-1 resize-none bg-transparent py-1.5 text-[15px] leading-[1.375rem] text-[#dbdee1] placeholder:text-ink-500 focus:outline-none"
        />
        <MobileToolsMenu
          channelId={channelId}
          value={value}
          mediaCount={media.length}
          pollOpen={pollOpen}
          canPoll={canPoll}
          onTogglePoll={togglePoll}
          onBeforeOpen={() => {
            setGifOpen(false);
            setEmojiOpen(false);
          }}
        />
        <ScheduleTool
          channelId={channelId}
          value={value}
          mediaCount={media.length}
          variant="toolbar"
        />
        {canPoll ? <PollTool pollOpen={pollOpen} onToggle={togglePoll} variant="toolbar" /> : null}
        <GifButton
          open={gifOpen}
          setOpen={(open) => {
            setGifOpen(open);
            if (open) setEmojiOpen(false);
          }}
          onPick={(url) => void sendGif(channelId, url)}
        />
        <StickerButton channelId={channelId} />
        <EmojiButton
          open={emojiOpen}
          setOpen={(open) => {
            setEmojiOpen(open);
            if (open) setGifOpen(false);
          }}
          onPick={insert}
        />
        <button
          type="button"
          onClick={() => void submit()}
          disabled={(!value.trim() && media.length === 0) || sending || uploading}
          className={`mb-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition disabled:opacity-60 ${
            value.trim() || media.length > 0
              ? 'bg-tide-400 text-white hover:bg-tide-500'
              : 'cursor-not-allowed text-ink-500'
          }`}
          title="Send"
          aria-label="Send"
        >
          <Send size={18} />
        </button>
      </div>
      {uploading || value.length > 3600 ? (
        <div className="mt-1 flex justify-between px-1 text-[10px] text-ink-500">
          <span>{uploading ? 'Uploading…' : ''}</span>
          {value.length > 3600 ? <span>{value.length} / 4000</span> : null}
        </div>
      ) : null}
    </div>
  );
}

export function TypingIndicator({ channelId }: { channelId: string }) {
  const typers = useApp((state) => state.typing[channelId] ?? NO_TYPERS);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 1500);
    return () => window.clearInterval(timer);
  }, []);

  const active = typers.filter((entry) => entry.until > Date.now());
  if (!active.length) return <div className="h-5" data-tick={tick} />;
  const names = active.map((entry) => entry.displayName);
  const label =
    names.length === 1
      ? `${names[0]} is typing`
      : names.length === 2
        ? `${names[0]} and ${names[1]} are typing`
        : `${names.length} people are typing`;

  return (
    <div className="flex h-5 items-center gap-1.5 px-1 text-[13px] text-[#dbdee1]">
      <span className="flex gap-0.5">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            className="h-1.5 w-1.5 animate-bounce rounded-full bg-[#b5bac1]"
            style={{ animationDelay: `${dot * 120}ms` }}
          />
        ))}
      </span>
      {label}
    </div>
  );
}
