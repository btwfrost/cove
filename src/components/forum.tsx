import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Lock,
  MessagesSquare,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Send,
  Unlock,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { loadReplies, markRead, sendMessage } from '../lib/chat';
import { useApp } from '../lib/store';
import { buildMentionSet } from '../lib/mentions';
import { fullStamp, messageStamp } from '../lib/time';
import type { Channel, ForumPost, ForumSort, GuildMember, Message, User } from '../lib/types';
import { Avatar, Button } from './ui';
import { MessageRow } from './chat/messageRow';

const NO_MEMBERS: GuildMember[] = [];
const NO_TAGS: string[] = [];

function mentionName(event: Event): string | null {
  const name = (event as CustomEvent<{ name?: string }>).detail?.name?.trim().replace(/^@+/, '');
  return name || null;
}

function appendMention(current: string, name: string): string {
  const gap = current && !/\s$/.test(current) ? ' ' : '';
  return `${current}${gap}@${name} `;
}

/** The open forum channel: post list or one post with its replies. */
export function ForumView({ channel }: { channel: Channel }) {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const me = useApp((state) => state.user);
  const canSend = useApp((state) => state.canSend[channel.id] ?? true);
  const canPin = useApp((state) => state.canPin[channel.id] ?? false);
  const canManageMessages = useApp((state) => state.canManageMessages[channel.id] ?? false);
  const myMember = guild?.members.find((member) => member.id === me?.id);
  const timedOut = (myMember?.timeoutUntil ?? 0) > Date.now();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [listPost, setListPost] = useState<ForumPost | null>(null);

  useEffect(() => {
    setSelectedId(null);
    setListPost(null);
  }, [channel.id]);

  if (selectedId) {
    return (
      <ForumPostDetail
        channel={channel}
        postId={selectedId}
        listPost={listPost}
        me={me}
        canSend={canSend}
        timedOut={timedOut}
        canPin={canPin}
        canManageMessages={canManageMessages}
        onBack={() => {
          setSelectedId(null);
          setListPost(null);
        }}
      />
    );
  }

  return (
    <ForumList
      channel={channel}
      canSend={canSend}
      timedOut={timedOut}
      onOpen={(post) => {
        setListPost(post);
        setSelectedId(post.id);
      }}
    />
  );
}

function ForumList({
  channel,
  canSend,
  timedOut,
  onOpen,
}: {
  channel: Channel;
  canSend: boolean;
  timedOut: boolean;
  onOpen: (post: ForumPost) => void;
}) {
  const [posts, setPosts] = useState<ForumPost[] | null>(null);
  const [tags, setTags] = useState<string[]>(channel.forumTags ?? NO_TAGS);
  const [sort, setSort] = useState<ForumSort>('active');
  const [tag, setTag] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [composing, setComposing] = useState(false);

  const load = useCallback(
    async (quiet = false) => {
      try {
        const data = await api.forumPosts(channel.id, { sort, tag });
        setPosts(data.posts);
        setTags(data.tags ?? []);
        setError('');
        if (document.hasFocus()) markRead(channel.id);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : 'Could not load forum posts.');
        if (!quiet) setPosts([]);
      }
    },
    [channel.id, sort, tag],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    setTag(null);
  }, [channel.id]);

  useEffect(() => {
    function onChange(event: Event) {
      const detail = (event as CustomEvent<{ channelId?: string }>).detail;
      if (detail?.channelId === channel.id) void load(true);
    }
    function onFocus() {
      if (document.hasFocus()) void load(true);
    }
    window.addEventListener('cove:forum-change', onChange);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('cove:forum-change', onChange);
      window.removeEventListener('focus', onFocus);
    };
  }, [channel.id, load]);

  const filterTags = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const entry of [...tags, ...(posts ?? []).flatMap((post) => post.forumTags ?? [])]) {
      const key = entry.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(entry);
    }
    return list;
  }, [tags, posts]);

  const allTags = tags.length > 0 ? tags : channel.forumTags ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-ink-700/70 bg-ink-800 px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-2 text-base font-semibold text-white">
              <MessagesSquare size={18} className="text-ink-400" /> Forum posts
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {posts ? `${posts.length} ${posts.length === 1 ? 'post' : 'posts'}` : 'Loading posts'}
              {tag ? ` tagged “${tag}”` : ''}
            </p>
          </div>
          <div
            className="flex rounded-[4px] border border-ink-700 bg-ink-900/60 p-0.5 text-xs"
            role="group"
            aria-label="Sort posts"
          >
            {(['active', 'new'] as ForumSort[]).map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => setSort(option)}
                aria-pressed={sort === option}
                className={`rounded-[3px] px-2.5 py-1 font-medium transition ${
                  sort === option
                    ? 'bg-ink-700 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {option === 'active' ? 'Active' : 'New'}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void load()}
            title="Refresh posts"
            aria-label="Refresh posts"
            className="rounded-[4px] border border-ink-700 p-1.5 text-slate-400 transition hover:border-tide-500/50 hover:text-white"
          >
            <RefreshCw size={14} />
          </button>
          <Button
            type="button"
            onClick={() => setComposing(true)}
            disabled={!canSend || timedOut}
            className="px-3 py-1.5 text-xs"
          >
            <Plus size={14} /> New post
          </Button>
        </div>
        {filterTags.length > 0 ? (
          <div className="mx-auto mt-2 flex max-w-4xl flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setTag(null)}
              className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                tag === null
                  ? 'border-tide-500/50 bg-tide-500/15 text-tide-200'
                  : 'border-ink-700 text-slate-400 hover:border-ink-600 hover:text-slate-200'
              }`}
            >
              All
            </button>
            {filterTags.map((entry) => (
              <button
                key={entry}
                type="button"
                onClick={() => setTag(tag === entry ? null : entry)}
                className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                  tag === entry
                    ? 'border-tide-500/50 bg-tide-500/15 text-tide-200'
                    : 'border-ink-700 text-slate-400 hover:border-ink-600 hover:text-slate-200'
                }`}
              >
                {entry}
              </button>
            ))}
          </div>
        ) : null}
        {timedOut ? (
          <p className="mx-auto mt-2 max-w-4xl text-[11px] text-amber-200">
            You are timed out in this server. You can still read and react, but not post.
          </p>
        ) : !canSend ? (
          <p className="mx-auto mt-2 max-w-4xl text-[11px] text-slate-500">
            Only staff can start new posts here. You can still read.
          </p>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-6">
        <div className="mx-auto max-w-4xl">
          {error ? (
            <div className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => void load()}
                className="shrink-0 font-medium underline"
              >
                Try again
              </button>
            </div>
          ) : null}

          {posts === null ? (
            <div className="space-y-2" aria-label="Loading forum posts">
              {[0, 1, 2].map((entry) => (
                <div
                  key={entry}
                  className="h-[104px] animate-pulse rounded-lg border border-ink-700 bg-ink-850/60"
                />
              ))}
            </div>
          ) : posts.length === 0 ? (
            <div className="flex flex-col items-center rounded-lg border border-dashed border-ink-700 bg-ink-850/40 px-4 py-12 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-full bg-ink-750 text-slate-300">
                <MessagesSquare size={26} />
              </div>
              <h3 className="mt-3 text-base font-semibold text-white">
                {tag ? 'No posts with this tag' : 'Start the first post'}
              </h3>
              <p className="mt-1 max-w-sm text-sm leading-relaxed text-slate-500">
                {tag
                  ? 'Try another tag or show all posts.'
                  : 'Give it a clear title and a tag so people can find it.'}
              </p>
              {tag ? (
                <Button variant="subtle" className="mt-3" onClick={() => setTag(null)}>
                  Show all posts
                </Button>
              ) : canSend && !timedOut ? (
                <Button className="mt-3" onClick={() => setComposing(true)}>
                  <Plus size={15} /> New post
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="space-y-2">
              {posts.map((post) => {
                const authorName = post.author?.displayName ?? 'Someone';
                const authorColor = post.author?.avatarColor ?? '#5865f2';
                const activeAt = post.lastActivityAt ?? post.createdAt;
                return (
                  <button
                    key={post.id}
                    type="button"
                    onClick={() => onOpen(post)}
                    className="group block w-full rounded-lg border border-ink-700 bg-ink-850/50 px-3 py-3 text-left transition hover:border-ink-600 hover:bg-ink-850 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tide-400 sm:px-4"
                  >
                    <div className="flex items-start gap-3">
                      <Avatar
                        name={authorName}
                        color={authorColor}
                        size={36}
                        src={post.author?.avatarUrl ?? null}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {post.forumPinnedAt ? (
                            <span className="inline-flex items-center gap-0.5 rounded bg-tide-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-tide-200">
                              <Pin size={10} /> Pinned
                            </span>
                          ) : null}
                          {post.forumLocked ? (
                            <span className="inline-flex items-center gap-0.5 rounded bg-amber-400/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                              <Lock size={10} /> Locked
                            </span>
                          ) : null}
                          <h3 className="min-w-0 truncate text-[15px] font-semibold leading-5 text-white group-hover:text-tide-100">
                            {post.forumTitle || 'Untitled post'}
                          </h3>
                        </div>
                        <p className="mt-0.5 text-[11px] text-ink-500">
                          {authorName} · {messageStamp(post.createdAt)}
                        </p>
                        {post.content ? (
                          <p className="mt-1.5 line-clamp-2 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-400">
                            {post.content}
                          </p>
                        ) : null}
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {(post.forumTags ?? []).map((entry) => (
                            <span
                              key={entry}
                              className="rounded-full border border-ink-600 bg-ink-900/60 px-2 py-0.5 text-[10px] font-medium text-slate-300"
                            >
                              {entry}
                            </span>
                          ))}
                          <span className="ml-auto text-[11px] text-ink-500">
                            {post.replyCount} {post.replyCount === 1 ? 'reply' : 'replies'} · last
                            activity {messageStamp(activeAt)}
                          </span>
                        </div>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {composing ? (
        <NewPostDialog
          channel={channel}
          channelTags={allTags}
          onClose={() => setComposing(false)}
          onCreated={(post) => {
            setComposing(false);
            setPosts((current) => [post, ...(current ?? [])]);
            onOpen(post);
          }}
        />
      ) : null}
    </div>
  );
}

function NewPostDialog({
  channel,
  channelTags,
  onClose,
  onCreated,
}: {
  channel: Channel;
  channelTags: string[];
  onClose: () => void;
  onCreated: (post: ForumPost) => void;
}) {
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [freeTags, setFreeTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const contentRef = useRef<HTMLTextAreaElement>(null);
  const usesChannelTags = channelTags.length > 0;

  useEffect(() => {
    function onMention(event: Event) {
      const name = mentionName(event);
      if (!name) return;
      setContent((current) => appendMention(current, name));
      requestAnimationFrame(() => contentRef.current?.focus());
    }
    window.addEventListener('cove:mention', onMention);
    return () => window.removeEventListener('cove:mention', onMention);
  }, []);

  function toggleTag(entry: string) {
    setError('');
    setPicked((current) => {
      if (current.includes(entry)) return current.filter((item) => item !== entry);
      if (current.length >= 5) {
        setError('Pick up to 5 tags.');
        return current;
      }
      return [...current, entry];
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    if (title.trim().length < 2) {
      setError('Give the post a title.');
      return;
    }
    if (!content.trim()) {
      setError('Write something for the post.');
      return;
    }
    const tags = usesChannelTags
      ? picked
      : freeTags
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean)
          .slice(0, 3);
    setBusy(true);
    try {
      const data = await api.createForumPost(channel.id, {
        title: title.trim(),
        content: content.trim(),
        tags,
      });
      onCreated(data.post);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not create the post.');
    }
    setBusy(false);
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center overflow-y-auto bg-ink-950/75 p-3 backdrop-blur-sm"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <form
        onSubmit={submit}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="New forum post"
        className="my-auto w-full max-w-lg rounded-lg border border-ink-900 bg-ink-800 p-4 shadow-panel"
      >
        <div className="flex items-center gap-2">
          <MessagesSquare size={18} className="text-tide-300" />
          <h2 className="min-w-0 flex-1 text-base font-semibold text-white">New post in #{channel.name}</h2>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Close"
            className="rounded p-1 text-slate-400 transition hover:bg-ink-700 hover:text-white disabled:opacity-50"
          >
            <X size={16} />
          </button>
        </div>

        <label className="mt-4 block">
          <span className="text-xs font-semibold text-slate-300">Title</span>
          <input
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="What is this about?"
            maxLength={100}
            required
            className="mt-1 w-full rounded-[4px] border border-ink-600 bg-ink-900 px-3 py-2 text-sm text-slate-100 outline-none placeholder:text-slate-600 focus:border-tide-500/60"
          />
        </label>

        <label className="mt-3 block">
          <span className="text-xs font-semibold text-slate-300">Post</span>
          <textarea
            ref={contentRef}
            value={content}
            onChange={(event) => setContent(event.target.value)}
            placeholder="Share the details, ask a question, or show your work."
            rows={5}
            maxLength={4000}
            required
            className="mt-1 w-full resize-y rounded-[4px] border border-ink-600 bg-ink-900 px-3 py-2 text-sm leading-relaxed text-slate-100 outline-none placeholder:text-slate-600 focus:border-tide-500/60"
          />
        </label>

        <div className="mt-3">
          <span className="text-xs font-semibold text-slate-300">
            Tags {usesChannelTags ? '(up to 5)' : '(up to 3, comma separated)'}
          </span>
          {usesChannelTags ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {channelTags.map((entry) => {
                const on = picked.includes(entry);
                return (
                  <button
                    key={entry}
                    type="button"
                    onClick={() => toggleTag(entry)}
                    aria-pressed={on}
                    className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                      on
                        ? 'border-tide-500/50 bg-tide-500/15 text-tide-200'
                        : 'border-ink-600 text-slate-400 hover:border-ink-500 hover:text-slate-200'
                    }`}
                  >
                    {entry}
                  </button>
                );
              })}
            </div>
          ) : (
            <input
              value={freeTags}
              onChange={(event) => setFreeTags(event.target.value)}
              placeholder="help, showcase"
              className="mt-1.5 w-full rounded-[4px] border border-ink-600 bg-ink-900 px-3 py-2 text-sm text-slate-100 outline-none placeholder:text-slate-600 focus:border-tide-500/60"
            />
          )}
        </div>

        {error ? <p className="mt-3 text-xs text-rose-300">{error}</p> : null}

        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !title.trim() || !content.trim()}>
            {busy ? 'Posting…' : 'Create post'}
          </Button>
        </div>
      </form>
    </div>
  );
}

function ForumPostDetail({
  channel,
  postId,
  listPost,
  me,
  canSend,
  timedOut,
  canPin,
  canManageMessages,
  onBack,
}: {
  channel: Channel;
  postId: string;
  listPost: ForumPost | null;
  me: User | null;
  canSend: boolean;
  timedOut: boolean;
  canPin: boolean;
  canManageMessages: boolean;
  onBack: () => void;
}) {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const members = guild?.members ?? NO_MEMBERS;
  const currentUserId = me?.id ?? null;
  const memberById = useMemo(() => new Map(members.map((member) => [member.id, member])), [members]);
  const knownMentions = useMemo(
    () => buildMentionSet(guild?.roles, members),
    [guild?.roles, members],
  );
  const [thread, setThread] = useState<{ parent: Message; replies: Message[] } | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [metaBusy, setMetaBusy] = useState(false);
  const [metaError, setMetaError] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingMeta, setEditingMeta] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [tagDraft, setTagDraft] = useState<string[]>([]);
  const [freeTagDraft, setFreeTagDraft] = useState('');
  const [metaSaving, setMetaSaving] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const channelTags = channel.forumTags ?? NO_TAGS;

  const load = useCallback(
    async (quiet = false) => {
      try {
        const data = await loadReplies(postId);
        if (!data) {
          setMissing(true);
          setThread(null);
          return;
        }
        setMissing(false);
        setThread(data);
        if (!quiet) setError('');
        if (document.hasFocus()) markRead(channel.id);
      } catch (reason) {
        if (!quiet) setError(reason instanceof Error ? reason.message : 'Could not load the post.');
      }
    },
    [postId, channel.id],
  );

  useEffect(() => {
    setThread(null);
    setMissing(false);
    setEditingId(null);
    setEditingMeta(false);
    setDraft('');
    void load();
  }, [load]);

  useEffect(() => {
    function onChange(event: Event) {
      const detail = (event as CustomEvent<{ channelId?: string }>).detail;
      if (!detail?.channelId || detail.channelId === channel.id) void load(true);
    }
    function onFocus() {
      if (document.hasFocus()) void load(true);
    }
    window.addEventListener('cove:forum-change', onChange);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('cove:forum-change', onChange);
      window.removeEventListener('focus', onFocus);
    };
  }, [channel.id, load]);

  useEffect(() => {
    function onMention(event: Event) {
      const name = mentionName(event);
      if (!name) return;
      setDraft((current) => appendMention(current, name));
      requestAnimationFrame(() => replyRef.current?.focus());
    }
    window.addEventListener('cove:mention', onMention);
    return () => window.removeEventListener('cove:mention', onMention);
  }, []);

  useEffect(() => {
    if (thread) endRef.current?.scrollIntoView({ block: 'end' });
  }, [thread?.replies.length]);

  const parent = thread?.parent ?? null;
  const replies = thread?.replies ?? [];
  const locked = Boolean(parent?.forumLocked);
  const authorMember = useMemo(() => {
    if (!parent) return null;
    const fromGuild = memberById.get(parent.authorId) ?? null;
    if (fromGuild) return fromGuild;
    const fallback = listPost?.id === parent.id ? listPost.author : null;
    if (!fallback) return null;
    return {
      ...fallback,
      role: 'member',
      status: 'offline',
      tag: '',
      username: fallback.username,
      displayName: fallback.displayName,
      avatarColor: fallback.avatarColor,
    } as GuildMember;
  }, [parent, memberById, listPost]);
  const parentAuthorName = authorMember?.displayName ?? 'Someone';

  async function sendReply() {
    const content = draft.trim();
    if (!content || sending || !parent) return;
    setSending(true);
    const sent = await sendMessage(channel.id, content, {
      id: parent.id,
      authorName: parentAuthorName,
      content: parent.content.slice(0, 80),
    });
    if (sent) {
      setDraft('');
      await load(true);
    }
    setSending(false);
  }

  async function updateMeta(patch: { locked?: boolean; pinned?: boolean }) {
    if (!parent || metaBusy) return;
    setMetaBusy(true);
    setMetaError('');
    try {
      const data = await api.updateForumMeta(parent.id, patch);
      setThread((current) =>
        current ? { parent: { ...current.parent, ...data.post }, replies: current.replies } : current,
      );
    } catch (reason) {
      setMetaError(reason instanceof Error ? reason.message : 'Could not change the post.');
    }
    setMetaBusy(false);
  }

  function doneEditing() {
    setEditingId(null);
    void load(true);
  }

  function startMetaEdit() {
    if (!parent) return;
    setTitleDraft(parent.forumTitle ?? '');
    setTagDraft(parent.forumTags ?? []);
    setFreeTagDraft((parent.forumTags ?? []).join(', '));
    setMetaError('');
    setEditingMeta(true);
  }

  function toggleMetaTag(entry: string) {
    setTagDraft((current) => {
      if (current.includes(entry)) return current.filter((item) => item !== entry);
      if (current.length >= 5) return current;
      return [...current, entry];
    });
  }

  async function saveMeta() {
    if (!parent || metaSaving) return;
    const title = titleDraft.trim();
    if (title.length < 2) {
      setMetaError('Give the post a title.');
      return;
    }
    const tags =
      channelTags.length > 0
        ? tagDraft.filter((entry) => channelTags.includes(entry))
        : freeTagDraft
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean);
    setMetaSaving(true);
    setMetaError('');
    try {
      const data = await api.updateForumMeta(parent.id, { title, tags });
      setThread((current) =>
        current ? { parent: { ...current.parent, ...data.post }, replies: current.replies } : current,
      );
      setEditingMeta(false);
    } catch (reason) {
      setMetaError(reason instanceof Error ? reason.message : 'Could not change the post.');
    }
    setMetaSaving(false);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-ink-700/70 bg-ink-800 px-3 py-2 sm:px-6">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to forum posts"
          title="Back to forum posts"
          className="rounded p-1.5 text-slate-400 transition hover:bg-ink-700 hover:text-white"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-white">
            {parent?.forumTitle || 'Forum post'}
          </p>
          <p className="text-[11px] text-slate-500">
            {parent ? `${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}` : 'Opening post…'}
          </p>
        </div>
        {parent && canPin ? (
          <button
            type="button"
            disabled={metaBusy}
            onClick={() => void updateMeta({ pinned: !parent.forumPinnedAt })}
            className={`inline-flex items-center gap-1 rounded-[4px] border px-2.5 py-1.5 text-[11px] font-medium transition disabled:opacity-50 ${
              parent.forumPinnedAt
                ? 'border-tide-500/40 bg-tide-500/15 text-tide-200'
                : 'border-ink-600 text-slate-300 hover:text-white'
            }`}
          >
            <Pin size={12} /> {parent.forumPinnedAt ? 'Unpin' : 'Pin'}
          </button>
        ) : null}
        {parent && canManageMessages ? (
          <button
            type="button"
            disabled={metaBusy}
            onClick={() => void updateMeta({ locked: !parent.forumLocked })}
            className={`inline-flex items-center gap-1 rounded-[4px] border px-2.5 py-1.5 text-[11px] font-medium transition disabled:opacity-50 ${
              locked
                ? 'border-amber-400/40 bg-amber-400/10 text-amber-200'
                : 'border-ink-600 text-slate-300 hover:text-white'
            }`}
          >
            {locked ? <Unlock size={12} /> : <Lock size={12} />}
            {locked ? 'Unlock' : 'Lock'}
          </button>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-4 sm:px-6">
        <div className="mx-auto max-w-3xl">
          {metaError ? (
            <p className="mb-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {metaError}
            </p>
          ) : null}
          {missing ? (
            <div className="rounded-lg border border-ink-700 bg-ink-850/50 px-4 py-10 text-center">
              <p className="text-sm text-slate-300">This post is gone.</p>
              <Button variant="subtle" className="mt-3" onClick={onBack}>
                Back to posts
              </Button>
            </div>
          ) : error ? (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-3 text-xs text-rose-200">
              {error}
              <button
                type="button"
                onClick={() => void load()}
                className="ml-2 font-medium underline"
              >
                Try again
              </button>
            </div>
          ) : !thread || !parent ? (
            <p className="px-2 text-sm text-slate-500">Loading post…</p>
          ) : (
            <>
              <div className="mb-3 rounded-lg border border-ink-700 bg-ink-850/70 px-3 py-3 sm:px-4">
                <div className="flex flex-wrap items-center gap-1.5">
                  {parent.forumPinnedAt ? (
                    <span className="inline-flex items-center gap-0.5 rounded bg-tide-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-tide-200">
                      <Pin size={10} /> Pinned
                    </span>
                  ) : null}
                  {locked ? (
                    <span className="inline-flex items-center gap-0.5 rounded bg-amber-400/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200">
                      <Lock size={10} /> Locked
                    </span>
                  ) : null}
                  {(parent.forumTags ?? []).map((entry) => (
                    <span
                      key={entry}
                      className="rounded-full border border-ink-600 bg-ink-900/60 px-2 py-0.5 text-[10px] font-medium text-slate-300"
                    >
                      {entry}
                    </span>
                  ))}
                </div>
                {editingMeta ? (
                  <div className="mt-2 space-y-2 rounded-md border border-ink-700 bg-ink-900/50 p-3">
                    <label className="block">
                      <span className="text-[11px] font-semibold text-slate-300">Title</span>
                      <input
                        value={titleDraft}
                        onChange={(event) => setTitleDraft(event.target.value)}
                        maxLength={100}
                        className="mt-1 w-full rounded-[4px] border border-ink-600 bg-ink-900 px-2.5 py-1.5 text-sm text-slate-100 outline-none focus:border-tide-500/60"
                      />
                    </label>
                    <div>
                      <span className="text-[11px] font-semibold text-slate-300">
                        Tags {channelTags.length > 0 ? '(up to 5)' : '(up to 3, comma separated)'}
                      </span>
                      {channelTags.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {channelTags.map((entry) => {
                            const on = tagDraft.includes(entry);
                            return (
                              <button
                                key={entry}
                                type="button"
                                onClick={() => toggleMetaTag(entry)}
                                aria-pressed={on}
                                className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                                  on
                                    ? 'border-tide-500/50 bg-tide-500/15 text-tide-200'
                                    : 'border-ink-600 text-slate-400 hover:border-ink-500 hover:text-slate-200'
                                }`}
                              >
                                {entry}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <input
                          value={freeTagDraft}
                          onChange={(event) => setFreeTagDraft(event.target.value)}
                          placeholder="help, showcase"
                          className="mt-1.5 w-full rounded-[4px] border border-ink-600 bg-ink-900 px-2.5 py-1.5 text-sm text-slate-100 outline-none focus:border-tide-500/60"
                        />
                      )}
                    </div>
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => setEditingMeta(false)}
                        disabled={metaSaving}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        onClick={() => void saveMeta()}
                        disabled={metaSaving || titleDraft.trim().length < 2}
                      >
                        {metaSaving ? 'Saving…' : 'Save details'}
                      </Button>
                    </div>
                  </div>
                ) : parent && currentUserId === parent.authorId ? (
                  <button
                    type="button"
                    onClick={startMetaEdit}
                    className="mt-2 inline-flex items-center gap-1 text-[11px] font-medium text-tide-300 transition hover:text-tide-200"
                  >
                    <Pencil size={11} /> Edit title and tags
                  </button>
                ) : null}
                <h2 className="mt-2 text-xl font-bold leading-7 text-white">
                  {parent.forumTitle || 'Untitled post'}
                </h2>
                <p className="mt-1 text-[11px] text-ink-500">
                  {parentAuthorName} · {fullStamp(parent.createdAt)}
                </p>
              </div>

              <div className="rounded-lg border border-ink-700/70 bg-ink-800/40">
                <MessageRow
                  message={{ ...parent, replyTo: null, replyCount: 0 }}
                  member={authorMember}
                  grouped={false}
                  isOwn={currentUserId === parent.authorId}
                  canDelete={currentUserId === parent.authorId || canManageMessages}
                  canPin={false}
                  canManageRoles={false}
                  reactionRoles={[]}
                  knownMentions={knownMentions}
                  currentUserId={currentUserId}
                  editing={editingId === parent.id}
                  onStartEdit={() => setEditingId(parent.id)}
                  onStopEdit={doneEditing}
                />
              </div>

              <div className="mt-5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                <span>
                  {replies.length} {replies.length === 1 ? 'reply' : 'replies'}
                </span>
                <div className="h-px flex-1 bg-ink-700/70" />
              </div>

              {replies.length === 0 ? (
                <p className="mt-3 px-2 text-sm text-slate-500">
                  No replies yet. Start the discussion.
                </p>
              ) : (
                <div className="mt-1 space-y-1">
                  {replies.map((reply) => {
                    const member = memberById.get(reply.authorId) ?? null;
                    return (
                      <div
                        key={reply.id}
                        className="rounded-lg border border-ink-700/60 bg-ink-800/30"
                      >
                        <MessageRow
                          message={{ ...reply, replyTo: null }}
                          member={member}
                          grouped={false}
                          isOwn={currentUserId === reply.authorId}
                          canDelete={currentUserId === reply.authorId || canManageMessages}
                          canPin={false}
                          canManageRoles={false}
                          reactionRoles={[]}
                          knownMentions={knownMentions}
                          currentUserId={currentUserId}
                          editing={editingId === reply.id}
                          onStartEdit={() => setEditingId(reply.id)}
                          onStopEdit={doneEditing}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
              <div ref={endRef} />
            </>
          )}
        </div>
      </div>

      {thread && parent && !missing ? (
        locked ? (
          <div className="flex shrink-0 items-center gap-2 border-t border-ink-700/70 px-4 py-3 text-xs text-amber-200">
            <Lock size={13} /> This post is locked. New replies are off.
          </div>
        ) : timedOut ? (
          <div className="shrink-0 border-t border-amber-400/20 bg-amber-400/[0.06] px-4 py-3 text-xs text-amber-200">
            You are timed out in this server. You can still read, but cannot reply.
          </div>
        ) : !canSend ? (
          <div className="flex shrink-0 items-center gap-2 border-t border-ink-700/70 px-4 py-3 text-xs text-slate-500">
            <Lock size={13} /> Only staff can reply in this channel.
          </div>
        ) : (
          <div className="shrink-0 border-t border-ink-700/70 px-3 py-3 sm:px-6">
            <div className="mx-auto flex max-w-3xl items-end gap-2 rounded-lg border border-ink-650 bg-ink-750/70 px-3 py-2">
              <textarea
                ref={replyRef}
                value={draft}
                rows={1}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void sendReply();
                  }
                }}
                placeholder="Reply to this post"
                maxLength={4000}
                className="max-h-32 min-h-[24px] flex-1 resize-none bg-transparent py-1 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => void sendReply()}
                disabled={!draft.trim() || sending}
                title="Send reply"
                aria-label="Send reply"
                className="mb-0.5 rounded-[4px] p-1.5 text-white transition disabled:cursor-not-allowed disabled:bg-ink-600 disabled:text-slate-500"
                style={{ background: 'var(--accent)' }}
              >
                <Send size={14} />
              </button>
            </div>
          </div>
        )
      ) : null}
    </div>
  );
}
