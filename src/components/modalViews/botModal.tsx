import { useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { closeModal, toast } from '../../lib/store';
import type { BotModalRow } from '../../lib/types';
import { Button, Field, Modal, inputClass } from '../ui';

/** A small text form opened by a bot command or component interaction. */
export function BotModal({
  modal,
}: {
  modal: {
    interactionId: string;
    title: string;
    components: BotModalRow[];
  };
}) {
  const fields = modal.components.flatMap((row) => row.components);
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((field) => [field.customId, field.value])),
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    for (const field of fields) {
      const value = values[field.customId] ?? '';
      if (field.required && !value.trim()) {
        setError(`${field.label} is required.`);
        return;
      }
      if (value.length < field.minLength) {
        setError(`${field.label} must be at least ${field.minLength} characters.`);
        return;
      }
      if (value.length > field.maxLength) {
        setError(`${field.label} is too long. Keep it to ${field.maxLength} characters.`);
        return;
      }
    }
    setBusy(true);
    setError('');
    try {
      await api.submitBotModal(modal.interactionId, values);
      closeModal();
      toast('Form sent.', 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send the form.');
      setBusy(false);
    }
  }

  return (
    <Modal title={modal.title} onClose={closeModal} width="max-w-lg">
      <form onSubmit={submit} noValidate className="space-y-4">
        {fields.map((field) => (
          <Field key={field.customId} label={field.label}>
            {field.style === 'paragraph' ? (
              <textarea
                value={values[field.customId] ?? ''}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [field.customId]: event.target.value }))
                }
                rows={4}
                maxLength={field.maxLength}
                placeholder={field.placeholder || undefined}
                aria-label={field.label}
                required={field.required}
                className={`${inputClass} resize-y`}
              />
            ) : (
              <input
                value={values[field.customId] ?? ''}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [field.customId]: event.target.value }))
                }
                maxLength={field.maxLength}
                placeholder={field.placeholder || undefined}
                aria-label={field.label}
                required={field.required}
                className={inputClass}
              />
            )}
          </Field>
        ))}
        {error ? <p className="text-sm text-rose-400">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={closeModal}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            Submit
          </Button>
        </div>
      </form>
    </Modal>
  );
}
