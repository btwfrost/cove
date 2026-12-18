import { useEffect, useState } from 'react';
import { loadLinkPreview } from '../../lib/linkPreview';
import type { LinkPreview } from '../../lib/types';

/** A compact preview card under a message. Pictures go through the server proxy. */
export function LinkPreviewCard({ url }: { url: string }) {
  const [preview, setPreview] = useState<LinkPreview | null | undefined>(undefined);
  const [imageBroken, setImageBroken] = useState(false);

  useEffect(() => {
    let alive = true;
    setPreview(undefined);
    setImageBroken(false);
    void loadLinkPreview(url).then((result) => {
      if (alive) setPreview(result);
    });
    return () => {
      alive = false;
    };
  }, [url]);

  if (!preview) return null;
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    host = '';
  }
  const site = preview.siteName || host;
  const imageSrc =
    preview.imageUrl && !imageBroken
      ? `/api/link-preview/image?url=${encodeURIComponent(preview.imageUrl)}`
      : null;

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer nofollow"
      onClick={(event) => event.stopPropagation()}
      className="mt-1.5 flex max-w-[520px] overflow-hidden rounded-[4px] border border-ink-700 border-l-[3px] border-l-tide-400/80 bg-ink-900/55 transition hover:border-ink-600 hover:border-l-tide-300 hover:bg-ink-900"
    >
      <span className="min-w-0 flex-1 px-3 py-2">
        {site ? (
          <span className="block truncate text-[11px] font-medium uppercase tracking-[0.04em] text-slate-500">
            {site}
          </span>
        ) : null}
        {preview.title ? (
          <span className="mt-0.5 block line-clamp-2 text-sm font-semibold leading-snug text-[#dbdee1]">
            {preview.title}
          </span>
        ) : null}
        {preview.description ? (
          <span className="mt-1 block line-clamp-3 whitespace-pre-wrap text-xs leading-relaxed text-slate-400">
            {preview.description}
          </span>
        ) : null}
      </span>
      {imageSrc ? (
        <img
          src={imageSrc}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setImageBroken(true)}
          className="hidden h-auto w-[132px] shrink-0 object-cover sm:block"
        />
      ) : null}
    </a>
  );
}
