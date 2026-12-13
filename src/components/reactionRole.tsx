import { useEffect, useState, type FormEvent } from 'react';
import { BadgeCheck, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { loadReactionRoles } from '../lib/chat';
import { closeModal, toast, useApp } from '../lib/store';
import type { ReactionRole } from '../lib/types';
import { Button, Field, Modal, inputClass } from './ui';

const QUICK_EMOJI = ['✅', '👍', '🎮', '🎉', '⭐', '👀'];
const BASE_ROLES = new Set(['owner', 'admin', 'member']);

/** One emoji on one message gives one made role. The owner or an admin sets it. */
export function ReactionRoleModal({
  messageId,
  channelId,
}: {
  messageId: string;
  channelId: string;
}) {
  const guild = useApp((state) => state.guilds.find((g) => g.id === state.activeGuildId) ?? null);
  const roles = (guild?.roles ?? []).filter((role) => !BASE_ROLES.has(role.id));
  const [emoji, setEmoji] = useState('✅');
  const [roleId, setRoleId] = useState('');
  const [existing, setExisting] = useState<ReactionRole | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .messageReactionRoles(messageId)
      .then(({ roles: found }) => {
        if (!alive) return;
        const first = found[0] ?? null;
        setExisting(first);
        if (first) {
          setEmoji(first.emoji);
          setRoleId(first.roleId);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [messageId]);

  useEffect(() => {
    if (!roleId && roles[0]) setRoleId(roles[0].id);
  }, [roleId, roles]);

  const cleanEmoji = emoji.trim();
  const canSave = Boolean(cleanEmoji) && Boolean(roleId) && !busy && !loading;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      // An old emoji on this message goes when the owner picks another one, so
      // the message never keeps two keys that give different roles.
      if (existing && existing.emoji !== cleanEmoji) {
        await api.deleteReactionRole(messageId, existing.emoji);
      }
      await api.setReactionRole(messageId, { emoji: cleanEmoji, roleId });
      await loadReactionRoles(channelId, true);
      toast('Reaction role saved.', 'success');
      closeModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The reaction role was not saved.');
      setBusy(false);
    }
  }

  async function remove() {
    if (!existing || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteReactionRole(messageId, existing.emoji);
      await loadReactionRoles(channelId, true);
      toast('Reaction role removed.', 'success');
      closeModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The reaction role was not removed.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Reaction role"
      subtitle="Anyone who reacts with this emoji gets the role. Removing the reaction takes it back."
      onClose={closeModal}
    >
      <form onSubmit={save} className="space-y-4">
        <div className="flex items-start gap-2 rounded-xl border border-tide-500/25 bg-tide-500/[0.06] px-3 py-2 text-xs leading-relaxed text-tide-100">
          <BadgeCheck size={15} className="mt-0.5 shrink-0" />
          <span>
            The message shows a small hint. A member can press the reaction under it to join the
            role, without an admin doing anything.
          </span>
        </div>

        <Field label="Emoji" hint="one emoji">
          <div className="flex flex-wrap gap-1.5">
            {QUICK_EMOJI.map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setEmoji(value)}
                aria-pressed={cleanEmoji === value}
                className={`rounded-lg border px-2 py-1 text-base transition ${
                  cleanEmoji === value
                    ? 'border-tide-500/60 bg-tide-500/10'
                    : 'border-ink-600 hover:border-ink-500'
                }`}
              >
                {value}
              </button>
            ))}
            <input
              className={`${inputClass} w-20 text-center`}
              value={emoji}
              onChange={(event) => setEmoji(event.target.value.slice(0, 8))}
              maxLength={8}
              aria-label="Custom emoji"
            />
          </div>
        </Field>

        <Field label="Role" hint={loading ? 'reading the message…' : undefined}>
          {roles.length === 0 ? (
            <p className="rounded-xl border border-ink-700 bg-ink-850/60 px-3 py-2 text-xs text-slate-400">
              This server has no made roles yet. Make one in Server settings, then come back.
            </p>
          ) : (
            <select
              className={inputClass}
              value={roleId}
              onChange={(event) => setRoleId(event.target.value)}
              required
            >
              {roles.map((role) => (
                <option key={role.id} value={role.id}>
                  {role.name}
                </option>
              ))}
            </select>
          )}
        </Field>

        {error ? (
          <p className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {error}
          </p>
        ) : null}

        <div className="flex items-center justify-between gap-2">
          {existing ? (
            <Button type="button" variant="ghost" onClick={() => void remove()} disabled={busy}>
              <Trash2 size={15} /> Remove
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button type="button" variant="ghost" onClick={closeModal}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSave}>
              {busy ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
