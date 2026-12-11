/**
 * Turns a picture the user picked into something small enough to store.
 * GIFs are passed through untouched so the animation keeps working; everything
 * else is cropped to the right shape and re-encoded as WebP.
 */

export type ImageKind = 'avatar' | 'banner' | 'icon';

const MAX_SOURCE = 8 * 1024 * 1024;
const MAX_OUT = 2 * 1024 * 1024;

const SHAPES: Record<ImageKind, { width: number; height: number }> = {
  avatar: { width: 512, height: 512 },
  icon: { width: 512, height: 512 },
  banner: { width: 1280, height: 480 },
};

export async function prepareImage(file: File, kind: ImageKind): Promise<Blob> {
  if (file.size > MAX_SOURCE) throw new Error('That picture is larger than 8 MB. Pick a smaller one.');

  if (file.type === 'image/gif') {
    if (file.size > MAX_OUT) throw new Error('A GIF must be under 2 MB.');
    return file;
  }

  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('Use a PNG, JPEG, GIF or WebP picture.');
  }

  const bitmap = await createImageBitmap(file);
  const { width, height } = SHAPES[kind];
  const scale = Math.max(width / bitmap.width, height / bitmap.height);
  const drawWidth = Math.round(bitmap.width * scale);
  const drawHeight = Math.round(bitmap.height * scale);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser cannot resize the picture.');
  context.imageSmoothingQuality = 'high';
  context.drawImage(
    bitmap,
    Math.round((width - drawWidth) / 2),
    Math.round((height - drawHeight) / 2),
    drawWidth,
    drawHeight,
  );
  bitmap.close();

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/webp', 0.9),
  );
  if (!blob) throw new Error('Could not read that picture.');
  if (blob.size > MAX_OUT) throw new Error('That picture is still too large after resizing.');
  return blob;
}
