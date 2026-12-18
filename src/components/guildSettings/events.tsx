import { useEffect, useState, type FormEvent } from 'react';
import { CalendarDays, Hash, MapPin, Plus, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { toast, useApp } from '../../lib/store';
import type { Guild, GuildEvent } from '../../lib/types';
import { Button, Field, inputClass } from '../ui';

function pad(value: number) {
  return String(value).padStart(2, '0');
}

function toInput(ms: number) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function nextTimes() {
  const start = new Date(Date.now() + 60 * 60_000);
  start.setMinutes(0, 0, 0);
  return {
    start: toInput(start.getTime()),
    end: toInput(start.getTime() + 60 * 60_000),
  };
}

const WHEN = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

const TIME = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function formatRange(event: GuildEvent) {
  const start = new Date(event.startsAt);
  const end = new Date(event.endsAt);
  const endText = start.toDateString() === end.toDateString() ? TIME.format(end) : WHEN.format(end);
  return `${WHEN.format(start)} – ${endText}`;
}

/** Scheduled server events with interested/going RSVPs. */
export function Events({ guild }: { guild: Guild }) {
  const myId = useApp((state) => state.user?.id);
  const canManage =
    guild.role === 'owner' ||
    guild.role === 'admin' ||
    Boolean(
      guild.members
        .find((member) => member.id === myId)
        ?.permissions?.includes('manageGuild'),
    );
  const [events, setEvents] = useState<GuildEvent[] | null>(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const initial = nextTimes();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [location, setLocation] = useState('');
  const [channelId, setChannelId] = useState('');
  const [startsAt, setStartsAt] = useState(initial.start);
  const [endsAt, setEndsAt] = useState(initial.end);

  async function load() {
    setError('');
    try {
      const data = await api.events(guild.id);
      setEvents(data.events);
    } catch (reason) {
      setEvents([]);
      setError(reason instanceof Error ? reason.message : 'Could not load events.');
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guild.id]);

  useEffect(() => {
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ guildId?: string }>).detail;
      if (!detail?.guildId || detail.guildId === guild.id) void load();
    };
    window.addEventListener('cove:events-changed', onChanged);
    return () => window.removeEventListener('cove:events-changed', onChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guild.id]);

  function resetForm() {
    const fresh = nextTimes();
    setTitle('');
    setDescription('');
    setLocation('');
    setChannelId('');
    setStartsAt(fresh.start);
    setEndsAt(fresh.end);
    setEditingId(null);
    setFormError('');
  }

  function startEdit(event: GuildEvent) {
    setEditingId(event.id);
    setTitle(event.title);
    setDescription(event.description);
    setLocation(event.location);
    setChannelId(event.channelId ?? '');
    setStartsAt(toInput(event.startsAt));
    setEndsAt(toInput(event.endsAt));
    setFormError('');
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setFormError('');
    const cleanTitle = title.trim();
    const cleanLocation = location.trim();
    const start = new Date(startsAt).getTime();
    const end = new Date(endsAt).getTime();
    if (cleanTitle.length < 2) {
      setFormError('Give the event a title of at least 2 characters.');
      return;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      setFormError('Pick a start and end time.');
      return;
    }
    if (end <= start) {
      setFormError('The event must end after it starts.');
      return;
    }
    if (!channelId && !cleanLocation) {
      setFormError('Pick a channel, or give a place for the event.');
      return;
    }
    setSaving(true);
    const body = {
      title: cleanTitle,
      description: description.trim(),
      location: cleanLocation,
      channelId: channelId || null,
      startsAt: start,
      endsAt: end,
    };
    try {
      if (editingId) {
        const data = await api.updateEvent(guild.id, editingId, body);
        setEvents((current) =>
          (current ?? [])
            .map((entry) => (entry.id === editingId ? data.event : entry))
            .sort((a, b) => a.startsAt - b.startsAt),
        );
        toast('Event updated.', 'success');
      } else {
        const data = await api.createEvent(guild.id, body);
        setEvents((current) =>
          [...(current ?? []), data.event].sort((a, b) => a.startsAt - b.startsAt),
        );
        toast('Event added.', 'success');
      }
      resetForm();
    } catch (reason) {
      setFormError(reason instanceof Error ? reason.message : 'Could not save that event.');
    }
    setSaving(false);
  }

  async function rsvp(event: GuildEvent, status: 'interested' | 'going') {
    if (busyId) return;
    setBusyId(event.id);
    setError('');
    try {
      const data =
        event.myRsvp === status
          ? await api.clearEventRsvp(guild.id, event.id)
          : await api.rsvpEvent(guild.id, event.id, status);
      setEvents((current) =>
        (current ?? []).map((entry) => (entry.id === event.id ? data.event : entry)),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save your RSVP.');
    }
    setBusyId(null);
  }

  async function remove(event: GuildEvent) {
    if (busyId) return;
    if (!window.confirm(`Delete "${event.title}"?`)) return;
    setBusyId(event.id);
    setError('');
    try {
      await api.deleteEvent(guild.id, event.id);
      setEvents((current) => (current ?? []).filter((entry) => entry.id !== event.id));
      if (editingId === event.id) resetForm();
      toast('Event deleted.', 'info');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not delete that event.');
    }
    setBusyId(null);
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold text-white">
          <CalendarDays size={18} /> Events
        </h2>
        <p className="mt-1 text-xs text-slate-500">
          Plan voice calls, watch parties and other times to meet. Members can mark
          themselves interested or going.
        </p>
      </div>

      {canManage ? (
        <form
          onSubmit={save}
          className="space-y-3 rounded-lg border border-ink-700 bg-ink-900/40 p-3"
        >
          <p className="text-sm font-medium text-slate-200">
            {editingId ? 'Edit event' : 'New event'}
          </p>
          <Field label="Title">
            <input
              className={inputClass}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={80}
              placeholder="Friday game night"
            />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Starts">
              <input
                type="datetime-local"
                className={inputClass}
                value={startsAt}
                onChange={(event) => setStartsAt(event.target.value)}
              />
            </Field>
            <Field label="Ends">
              <input
                type="datetime-local"
                className={inputClass}
                value={endsAt}
                onChange={(event) => setEndsAt(event.target.value)}
              />
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Channel" hint="or leave empty and give a place below">
              <select
                className={inputClass}
                value={channelId}
                onChange={(event) => setChannelId(event.target.value)}
              >
                <option value="">No channel</option>
                {guild.channels.map((channel) => (
                  <option key={channel.id} value={channel.id}>
                    {channel.type === 'voice' ? 'Voice' : channel.type === 'forum' ? 'Forum' : 'Text'} · {channel.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Place" hint="only when no channel is picked">
              <input
                className={inputClass}
                value={location}
                onChange={(event) => setLocation(event.target.value)}
                maxLength={120}
                placeholder="Watch party link or room"
              />
            </Field>
          </div>
          <Field label="Description">
            <textarea
              className={inputClass}
              rows={2}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={500}
              placeholder="What should people bring or know?"
            />
          </Field>
          {formError ? <p className="text-xs text-rose-300">{formError}</p> : null}
          <div className="flex justify-end gap-2">
            {editingId ? (
              <Button type="button" variant="ghost" onClick={resetForm}>
                Cancel
              </Button>
            ) : null}
            <Button type="submit" disabled={saving}>
              {editingId ? null : <Plus size={14} />}{' '}
              {saving ? 'Saving…' : editingId ? 'Save changes' : 'Add event'}
            </Button>
          </div>
        </form>
      ) : null}

      {error ? <p className="text-xs text-rose-300">{error}</p> : null}

      {events === null ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : events.length === 0 ? (
        <div className="rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-6 text-center">
          <p className="text-sm text-slate-400">No upcoming events yet.</p>
          <p className="mt-1 text-xs text-slate-500">
            {canManage
              ? 'Add one above so people know when to meet.'
              : 'A server manager can add an event.'}
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {events.map((event) => (
            <li
              key={event.id}
              className="rounded-lg border border-ink-700 bg-ink-900/40 p-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="truncate text-sm font-semibold text-slate-100">
                      {event.title}
                    </p>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                        event.status === 'active'
                          ? 'bg-tide-500/20 text-tide-200'
                          : 'bg-ink-750 text-slate-300'
                      }`}
                    >
                      {event.status === 'active' ? 'Happening now' : 'Upcoming'}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">{formatRange(event)}</p>
                  <p className="mt-1 flex items-center gap-1 text-xs text-slate-500">
                    {event.channelId ? <Hash size={12} /> : <MapPin size={12} />}
                    <span className="truncate">
                      {event.channelId
                        ? event.channelName ?? 'Channel'
                        : event.location || 'No place set'}
                    </span>
                  </p>
                  {event.description ? (
                    <p className="mt-2 whitespace-pre-wrap break-words text-xs text-slate-400">
                      {event.description}
                    </p>
                  ) : null}
                </div>
                {canManage ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busyId === event.id}
                      onClick={() => startEdit(event)}
                      className="rounded-lg border border-ink-600 px-2 py-1 text-[11px] font-medium text-slate-400 transition hover:text-slate-200 disabled:opacity-50"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      disabled={busyId === event.id}
                      onClick={() => void remove(event)}
                      title={`Delete ${event.title}`}
                      aria-label={`Delete ${event.title}`}
                      className="rounded-lg border border-ink-600 p-1.5 text-slate-400 transition hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-50"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ) : null}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {(['interested', 'going'] as const).map((status) => {
                  const active = event.myRsvp === status;
                  return (
                    <button
                      key={status}
                      type="button"
                      disabled={busyId === event.id}
                      aria-pressed={active}
                      onClick={() => void rsvp(event, status)}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-50 ${
                        active
                          ? 'border-tide-500/40 bg-tide-500/15 text-tide-200'
                          : 'border-ink-600 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {status === 'interested' ? 'Interested' : 'Going'}
                    </button>
                  );
                })}
                <span className="text-[11px] text-slate-500">
                  {event.interestedCount} interested · {event.goingCount} going
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
