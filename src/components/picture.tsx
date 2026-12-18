import { useRef, useState } from 'react';
import { ImagePlus, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { prepareImage, type ImageKind } from '../lib/image';
import { toast } from '../lib/store';
import { Avatar, Banner } from './ui';

/**
 * One picture field: shows the current picture, uploads the new one, and tells
 * the parent the media id so it can save the choice on its own form.
 */
export function PicturePicker({
  label,
  hint,
  kind,
  url,
  color = '#5865f2',
  name = 'Cove',
  disabled = false,
  onUploaded,
  onClear,
}: {
  label: string;
  hint?: string;
  kind: ImageKind;
  url?: string | null;
  color?: string;
  name?: string;
  disabled?: boolean;
  onUploaded: (media: { id: string; url: string }) => void | Promise<void>;
  onClear: () => void | Promise<void>;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function pick(file: File | undefined) {
    if (!file || busy || disabled) return;
    setBusy(true);
    try {
      const blob = await prepareImage(file, kind);
      const { media } = await api.uploadImage(blob, kind);
      await onUploaded(media);
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not upload that picture.', 'error');
    }
    setBusy(false);
    if (inputRef.current) inputRef.current.value = '';
  }

  return (
    <div className="rounded-lg border border-ink-900 bg-ink-900/50 p-3">
      <div className="flex items-start gap-3">
        <div className="shrink-0">
          {kind === 'banner' || kind === 'server-banner' ? (
            <div className="w-24 overflow-hidden rounded-lg">
              <Banner src={url} color={color} height={54} />
            </div>
          ) : (
            <Avatar name={name} color={color} size={54} src={url} rounded={kind === 'icon' ? 'squircle' : 'full'} />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-slate-200">{label}</p>
          <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
            {hint ?? 'Up to 10 MB. Large pictures are resized for you. GIFs stay animated.'}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || disabled}
              onClick={() => inputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:border-ink-500 hover:text-white disabled:opacity-50"
            >
              <ImagePlus size={13} />
              {busy ? 'Uploading…' : url ? 'Change' : 'Upload'}
            </button>
            {url ? (
              <button
                type="button"
                disabled={busy || disabled}
                onClick={() => void onClear()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-ink-600 px-2.5 py-1.5 text-xs font-medium text-slate-400 transition hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-50"
              >
                <Trash2 size={13} /> Remove
              </button>
            ) : null}
          </div>
        </div>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={(event) => void pick(event.target.files?.[0])}
      />
    </div>
  );
}
