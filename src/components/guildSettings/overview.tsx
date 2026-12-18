import { useState, type FormEvent } from 'react';
import { Hash, MessagesSquare, Radio, Volume2 } from 'lucide-react';
import { api } from '../../lib/api';
import { openModal, store, toast } from '../../lib/store';
import type { Guild } from '../../lib/types';
import { Avatar, Banner, Button, Field, inputClass } from '../ui';
import { PicturePicker } from '../picture';
import { COLORS } from './shared';
import { WelcomeRow } from './overviewSections/welcomeRow';
import { TemplateRow } from './overviewSections/templateRow';
import { DirectoryRow } from './overviewSections/directoryRow';
import { RetentionRow } from './overviewSections/retentionRow';
import { TwoFactorRow } from './overviewSections/twoFactorRow';

/** Name, icon, colour, old messages and the two-factor rule. */
export function Overview({ guild }: { guild: Guild }) {
  const [name, setName] = useState(guild.name);
  const [color, setColor] = useState(guild.iconColor);
  const [iconId, setIconId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canEdit = guild.role === 'owner' || guild.role === 'admin';

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    try {
      const { guild: updated } = await api.updateGuild(guild.id, {
        name: name.trim(),
        iconColor: color,
        ...(iconId === null ? {} : { iconMediaId: iconId }),
      });
      store.set((state) => ({
        guilds: state.guilds.map((entry) =>
          entry.id === updated.id ? { ...updated, role: entry.role } : entry,
        ),
      }));
      toast('Server updated.', 'success');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save.', 'error');
    }
    setBusy(false);
  }

  return (
    <form onSubmit={save} className="space-y-4">
      <div className="overflow-hidden rounded-lg border border-ink-700">
        <Banner src={guild.bannerUrl} color={color} height={64} />
        <div className="-mt-6 flex items-end gap-3 bg-ink-900/50 px-3 pb-3">
          <Avatar name={name || guild.name} color={color} size={52} rounded="squircle" src={guild.iconUrl} />
          <div className="min-w-0 flex-1 pb-1">
            <p className="truncate text-sm font-semibold text-slate-100">{name || guild.name}</p>
            <p className="flex items-center gap-2 text-xs text-slate-500">
              <span>{guild.members.length} members</span>
              <span>·</span>
              <span>{guild.channels.length} channels</span>
            </p>
          </div>
        </div>
      </div>

      <PicturePicker
        label="Server icon"
        kind="icon"
        url={guild.iconUrl}
        color={color}
        name={name || guild.name}
        disabled={!canEdit}
        onUploaded={async (media) => {
          setIconId(media.id);
          const { guild: updated } = await api.updateGuild(guild.id, { iconMediaId: media.id });
          store.set((state) => ({
            guilds: state.guilds.map((entry) =>
              entry.id === updated.id ? { ...updated, role: entry.role } : entry,
            ),
          }));
        }}
        onClear={async () => {
          const { guild: updated } = await api.updateGuild(guild.id, { iconMediaId: null });
          setIconId(null);
          store.set((state) => ({
            guilds: state.guilds.map((entry) =>
              entry.id === updated.id ? { ...updated, role: entry.role } : entry,
            ),
          }));
        }}
      />

      <PicturePicker
        label="Server banner"
        hint="Shown at the top of this settings page. Up to 10 MB."
        kind="server-banner"
        url={guild.bannerUrl}
        color={color}
        name={name || guild.name}
        disabled={!canEdit}
        onUploaded={async (media) => {
          const { guild: updated } = await api.updateGuild(guild.id, {
            bannerMediaId: media.id,
          });
          store.set((state) => ({
            guilds: state.guilds.map((entry) =>
              entry.id === updated.id ? { ...updated, role: entry.role } : entry,
            ),
          }));
        }}
        onClear={async () => {
          const { guild: updated } = await api.updateGuild(guild.id, {
            bannerMediaId: null,
          });
          store.set((state) => ({
            guilds: state.guilds.map((entry) =>
              entry.id === updated.id ? { ...updated, role: entry.role } : entry,
            ),
          }));
        }}
      />

      <Field label="Server name">
        <input
          className={inputClass}
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={32}
          required
          disabled={!canEdit}
        />
      </Field>

      <Field label="Fallback colour" hint="shown when there is no icon">
        <div className="flex flex-wrap gap-2">
          {COLORS.map((value) => (
            <button
              key={value}
              type="button"
              disabled={!canEdit}
              onClick={() => setColor(value)}
              className={`h-8 w-8 rounded-lg transition disabled:opacity-40 ${
                color === value ? 'ring-2 ring-white ring-offset-2 ring-offset-ink-800' : ''
              }`}
              style={{ background: value }}
              aria-label={`Colour ${value}`}
            />
          ))}
        </div>
      </Field>

      <RetentionRow guild={guild} canEdit={canEdit} />

      <TwoFactorRow guild={guild} isOwner={guild.role === 'owner' && canEdit} />

      <WelcomeRow guild={guild} canEdit={canEdit} />

      <TemplateRow guild={guild} canEdit={canEdit} />

      <DirectoryRow guild={guild} isOwner={guild.role === 'owner' && canEdit} />

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink-700 pt-3">
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="ghost" onClick={() => openModal({ kind: 'invite' })}>
            Invite people
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => openModal({ kind: 'create-channel', type: 'text' })}
          >
            <Hash size={14} /> New channel
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => openModal({ kind: 'create-channel', type: 'voice' })}
          >
            <Volume2 size={14} /> New voice room
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => openModal({ kind: 'create-channel', type: 'stage' })}
          >
            <Radio size={14} /> New stage
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => openModal({ kind: 'create-channel', type: 'forum' })}
          >
            <MessagesSquare size={14} /> New forum
          </Button>
        </div>
        <Button type="submit" disabled={busy || !canEdit}>
          {busy ? 'Saving…' : 'Save changes'}
        </Button>
      </div>
    </form>
  );
}
