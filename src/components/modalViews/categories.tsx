import { useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { closeModal, store, toast, useApp } from '../../lib/store';
import { Button, Field, Modal, inputClass } from '../ui';

/** One small dialog for a new folder name, or a new name for an old one. */
export function CategoryName({
  guildId,
  categoryId,
  initial,
}: {
  guildId: string;
  categoryId?: string;
  initial: string;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clean = name.trim();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || clean.length < 1) return;
    setBusy(true);
    setError(null);
    try {
      if (categoryId) {
        const { category } = await api.updateCategory(categoryId, { name: clean });
        store.set((state) => ({
          guilds: state.guilds.map((guild) =>
            guild.id === guildId
              ? {
                  ...guild,
                  categories: (guild.categories ?? []).map((one) =>
                    one.id === categoryId ? category : one,
                  ),
                }
              : guild,
          ),
        }));
        toast('Category renamed.', 'success');
      } else {
        const { category } = await api.createCategory(guildId, { name: clean });
        store.set((state) => ({
          guilds: state.guilds.map((guild) =>
            guild.id === guildId
              ? { ...guild, categories: [...(guild.categories ?? []), category] }
              : guild,
          ),
        }));
        toast('Category added.', 'success');
      }
      closeModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That name was not saved.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={categoryId ? 'Rename category' : 'New category'}
      subtitle="A folder keeps the channel list short. Drag channels into it later."
      onClose={closeModal}
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Category name">
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Projects"
            maxLength={40}
            required
            autoFocus
          />
        </Field>
        <div className="flex min-h-[1.25rem] items-center justify-between gap-3 text-xs">
          <span className="text-slate-500">{clean.length} / 40</span>
          {error ? <span className="text-rose-300">{error}</span> : null}
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || clean.length < 1}>
            {busy ? 'Saving…' : categoryId ? 'Save name' : 'Create category'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Deleting a folder keeps its channels; they move back to the top. */
export function CategoryDelete({
  guildId,
  categoryId,
  name,
}: {
  guildId: string;
  categoryId: string;
  name: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteCategory(categoryId);
      store.set((state) => ({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId
            ? {
                ...guild,
                categories: (guild.categories ?? []).filter((one) => one.id !== categoryId),
                channels: guild.channels.map((channel) =>
                  channel.categoryId === categoryId ? { ...channel, categoryId: null } : channel,
                ),
              }
            : guild,
        ),
      }));
      toast('Category deleted.', 'success');
      closeModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete the category.');
      setBusy(false);
    }
  }

  return (
    <Modal title="Delete category" subtitle="The channels inside stay; they move to the top." onClose={closeModal}>
      <div className="space-y-4">
        <p className="text-sm text-slate-300">
          Delete <span className="font-semibold text-white">{name}</span>?
        </p>
        {error ? <p className="text-xs text-rose-300">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="button" variant="danger" onClick={() => void remove()} disabled={busy}>
            {busy ? 'Deleting…' : 'Delete category'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** A channel made straight inside a folder, in one small dialog. */
export function ChannelInCategory({
  guildId,
  categoryId,
  type,
}: {
  guildId: string;
  categoryId: string;
  type: 'text' | 'voice' | 'stage' | 'forum';
}) {
  const categoryName = useApp(
    (state) =>
      state.guilds
        .find((guild) => guild.id === guildId)
        ?.categories?.find((one) => one.id === categoryId)?.name ?? 'this category',
  );
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { channel } = await api.createChannel(guildId, { name: name.trim(), type });
      // The channel is made first, then moved into the folder in one more call.
      await api.updateChannel(channel.id, { categoryId }).catch(() => undefined);
      store.set((state) => ({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId
            ? { ...guild, channels: [...guild.channels, { ...channel, categoryId }] }
            : guild,
        ),
      }));
      if (type === 'text' || type === 'forum') {
        store.set({ activeChannelId: channel.id, mobile: 'chat' });
        if (type === 'text') void import('../../lib/chat').then((mod) => mod.loadMessages(channel.id));
      }
      toast('Channel added.', 'success');
      closeModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the channel.');
      setBusy(false);
    }
  }

  const title =
    type === 'forum'
      ? 'New forum'
      : type === 'text'
        ? 'New text channel'
        : type === 'stage'
          ? 'New stage'
          : 'New voice room';
  return (
    <Modal
      title={title}
      subtitle={`It goes inside ${categoryName}.${
        type === 'forum'
          ? ' Posts, tags and replies live here.'
          : type === 'stage'
            ? ' Speakers talk; everyone else listens.'
            : ''
      }`}
      onClose={closeModal}
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Channel name">
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={
              type === 'forum'
                ? 'show-and-tell'
                : type === 'text'
                  ? 'patch-notes'
                  : type === 'stage'
                    ? 'Town Hall'
                    : 'Late Night'
            }
            maxLength={32}
            required
            autoFocus
          />
        </Field>
        {error ? <p className="text-xs text-rose-300">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy ? 'Creating…' : 'Create channel'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function CreateChannel({ type }: { type: 'text' | 'voice' | 'stage' | 'forum' }) {
  const guildId = useApp((state) => state.activeGuildId);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!guildId || busy || !name.trim()) return;
    setBusy(true);
    try {
      const { channel } = await api.createChannel(guildId, { name: name.trim(), type });
      store.set((state) => ({
        guilds: state.guilds.map((guild) =>
          guild.id === guildId ? { ...guild, channels: [...guild.channels, channel] } : guild,
        ),
      }));
      if (type === 'text' || type === 'forum') {
        store.set({ activeChannelId: channel.id, mobile: 'chat' });
        if (type === 'text') void import('../../lib/chat').then((mod) => mod.loadMessages(channel.id));
      }
      closeModal();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not create the channel.', 'error');
      setBusy(false);
    }
  }

  const title =
    type === 'forum'
      ? 'New forum'
      : type === 'text'
        ? 'New text channel'
        : type === 'stage'
          ? 'New stage'
          : 'New voice room';
  return (
    <Modal
      title={title}
      subtitle={
        type === 'forum'
          ? 'Posts with titles, tags and replies. Add tags in channel settings.'
          : type === 'text'
            ? 'Lowercase words and dashes work best.'
            : type === 'stage'
              ? 'Speakers talk; everyone else listens. Up to 8 speakers.'
              : 'Up to 8 people can talk in one room.'
      }
      onClose={closeModal}
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Channel name">
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={
              type === 'forum'
                ? 'show-and-tell'
                : type === 'text'
                  ? 'patch-notes'
                  : type === 'stage'
                    ? 'Town Hall'
                    : 'Late Night'
            }
            maxLength={32}
            required
            autoFocus
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy ? 'Creating…' : 'Create channel'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
