import { useState } from 'react';
import { MessageText } from '../../lib/text';
import { gifLink } from '../../lib/gifLink';
import type { Message } from '../../lib/types';
import { AttachmentCard } from './attachmentCard';

/** Files in a message: video, picture or a downloadable card. */
export function MessageAttachments({ message }: { message: Message }) {
  const files =
    message.attachments && message.attachments.length
      ? message.attachments
      : message.mediaUrl
        ? [
            {
              url: message.mediaUrl,
              type: message.mediaType ?? ('image' as const),
              name: message.mediaName,
              size: message.mediaSize,
            },
          ]
        : [];
  if (files.length === 0) return null;
  if (message.stickerId) {
    const sticker = files.find((file) => file.type === 'image');
    if (!sticker) return null;
    return (
      <div className="mt-1.5">
        <button
          type="button"
          onClick={() => window.open(sticker.url, '_blank', 'noopener')}
          title="Open the sticker"
          className="block"
        >
          <img
            src={sticker.url}
            alt="Sticker"
            loading="lazy"
            className="h-40 w-40 max-w-full object-contain"
          />
        </button>
      </div>
    );
  }
  return (
    <div className="mt-1.5 flex flex-col items-start gap-2">
      {files.map((file, index) =>
        file.type === 'video' ? (
          <video
            key={`${file.url}-${index}`}
            src={file.url}
            controls
            playsInline
            preload="metadata"
            title={file.name || 'Video in the message'}
            className="block max-h-[300px] w-full max-w-[400px] rounded-lg border border-ink-900 bg-black"
          />
        ) : file.type === 'image' ? (
          <button
            key={`${file.url}-${index}`}
            type="button"
            onClick={() => window.open(file.url, '_blank', 'noopener')}
            title="Open the picture"
            className="block max-w-[400px] overflow-hidden rounded-lg border border-ink-900 bg-ink-900"
          >
            <img
              src={file.url}
              alt={file.name || 'Picture in the message'}
              loading="lazy"
              className="max-h-[260px] w-auto max-w-full object-contain"
            />
          </button>
        ) : (
          <AttachmentCard key={`${file.url}-${index}`} attachment={file} />
        ),
      )}
    </div>
  );
}

/** Shows a Giphy GIF when the whole message is such a link. */
export function GifInMessage({ content }: { content: string }) {
  const gif = gifLink(content);
  const [failed, setFailed] = useState(false);
  if (!gif) return null;
  if (failed) return <MessageText content={content} />;
  return (
    <a
      href={gif}
      target="_blank"
      rel="noreferrer noopener"
      title="Open the GIF"
      className="mt-1.5 block w-fit max-w-[400px] overflow-hidden rounded-lg border border-ink-900 bg-ink-900"
    >
      <img
        src={gif}
        alt="GIF in the message"
        loading="lazy"
        // Giphy accepts a request with no referrer.
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="max-h-[260px] w-auto max-w-full object-contain"
      />
    </a>
  );
}
