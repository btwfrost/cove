/**
 * Turns a picture the user picked into something small enough to store.
 * GIFs are passed through untouched so the animation keeps working; everything
 * else is cropped for a face or banner, or fitted for a chat, and re-encoded as
 * WebP. A large camera picture therefore works without another site.
 */

export type ImageKind = 'avatar' | 'banner' | 'server-banner' | 'icon' | 'message' | 'background';

const MAX_SOURCE = 10 * 1024 * 1024;
const MAX_OUT = 2 * 1024 * 1024;

const SHAPES: Record<Exclude<ImageKind, 'message'>, { width: number; height: number }> = {
  avatar: { width: 512, height: 512 },
  icon: { width: 512, height: 512 },
  banner: { width: 1280, height: 480 },
  'server-banner': { width: 1280, height: 480 },
  background: { width: 1920, height: 1080 },
};

const MESSAGE_MAX = 2048;
const QUALITIES = [0.9, 0.8, 0.7, 0.6, 0.5];

function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
}

export async function prepareImage(file: File, kind: ImageKind): Promise<Blob> {
  if (file.size > MAX_SOURCE) {
    throw new Error('That picture is larger than 10 MB. Pick a smaller one.');
  }

  if (file.type === 'image/gif') {
    if (file.size > MAX_SOURCE) throw new Error('A GIF must be under 10 MB.');
    return file;
  }

  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('Use a PNG, JPEG, GIF or WebP picture.');
  }

  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width > 12000 || bitmap.height > 12000) {
      throw new Error('That picture is too tall or too wide.');
    }

    let width: number;
    let height: number;
    let offsetX = 0;
    let offsetY = 0;
    let drawWidth: number;
    let drawHeight: number;

    if (kind === 'message') {
      const scale = Math.min(1, MESSAGE_MAX / Math.max(bitmap.width, bitmap.height));
      width = Math.max(1, Math.round(bitmap.width * scale));
      height = Math.max(1, Math.round(bitmap.height * scale));
      drawWidth = width;
      drawHeight = height;
    } else {
      const shape = SHAPES[kind];
      width = shape.width;
      height = shape.height;
      const scale = Math.max(width / bitmap.width, height / bitmap.height);
      drawWidth = Math.round(bitmap.width * scale);
      drawHeight = Math.round(bitmap.height * scale);
      offsetX = Math.round((width - drawWidth) / 2);
      offsetY = Math.round((height - drawHeight) / 2);
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('This browser cannot resize the picture.');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, offsetX, offsetY, drawWidth, drawHeight);

    let last: Blob | null = null;
    for (const quality of QUALITIES) {
      last = await encode(canvas, quality);
      if (last && last.size <= MAX_OUT) return last;
    }
    if (last) throw new Error('That picture is still too large after resizing.');
    throw new Error('Could not read that picture.');
  } finally {
    bitmap.close();
  }
}
