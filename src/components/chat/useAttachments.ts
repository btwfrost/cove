import { useRef, useState, type DragEvent } from 'react';
import { api } from '../../lib/api';
import { prepareImage } from '../../lib/image';
import { toast } from '../../lib/store';

export type ComposerAttachment = {
  id: string;
  url: string;
  type: 'image' | 'video' | 'file';
  name?: string;
  size?: number;
};

const MAX_VIDEO = 8 * 1024 * 1024;

/** The upload cap follows the plan. The server checks the same rule. */
function uploadCap(plan: string | undefined) {
  if (plan === 'pro') return 30 * 1024 * 1024;
  if (plan === 'plus') return 20 * 1024 * 1024;
  return 10 * 1024 * 1024;
}

/** Picked files, their upload state, and the drag-and-drop handlers. */
export function useAttachments(plan: string | undefined, onUploaded?: () => void) {
  const [media, setMedia] = useState<ComposerAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const attaching = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const maxBytes = uploadCap(plan);
  const maxMb = Math.round(maxBytes / (1024 * 1024));

  /** Uploads one or more picked files, in order. Five files per message. */
  async function attachMany(picked: FileList | File[]) {
    const files = Array.from(picked);
    if (files.length === 0) return;
    if (attaching.current) {
      toast('Wait for the current files to finish.', 'error');
      return;
    }
    if (media.length + files.length > 5) {
      toast('Send no more than five files in one message.', 'error');
      return;
    }
    attaching.current = true;
    setUploading(true);
    const added: ComposerAttachment[] = [];
    for (const file of files) {
      const image = file.type.startsWith('image/');
      const video = file.type === 'video/mp4' || file.type === 'video/webm';
      if (image && file.size > maxBytes) {
        toast(`${file.name} is too large. Pictures stay under ${maxMb} MB.`, 'error');
        continue;
      }
      if (video && file.size > MAX_VIDEO) {
        toast(`${file.name} is too large. Videos stay under 8 MB.`, 'error');
        continue;
      }
      if (!image && !video && file.size > maxBytes) {
        toast(`${file.name} is too large. Files stay under ${maxMb} MB.`, 'error');
        continue;
      }
      try {
        if (image) {
          // Large still pictures shrink in the browser. A GIF keeps its animation.
          const upload = await prepareImage(file, 'message');
          const { media: uploaded } = await api.uploadImage(upload, 'message');
          added.push({ ...uploaded, type: 'image', name: file.name, size: upload.size });
        } else if (video) {
          const { media: uploaded } = await api.uploadImage(file, 'video');
          added.push({ ...uploaded, type: 'video', name: file.name, size: file.size });
        } else {
          const { media: uploaded } = await api.uploadFile(file);
          added.push({
            ...uploaded,
            type: 'file',
            name: uploaded.name ?? file.name,
            size: uploaded.size ?? file.size,
          });
        }
      } catch (error) {
        toast(error instanceof Error ? error.message : `Could not upload ${file.name}.`, 'error');
      }
    }
    if (added.length) setMedia((current) => [...current, ...added]);
    attaching.current = false;
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
    onUploaded?.();
  }

  const dragHandlers = {
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      setDragging(true);
    },
    onDragLeave: () => setDragging(false),
    onDrop: (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragging(false);
      if (event.dataTransfer.files.length) void attachMany(event.dataTransfer.files);
    },
  };

  return { media, setMedia, uploading, dragging, fileRef, attachMany, dragHandlers };
}
