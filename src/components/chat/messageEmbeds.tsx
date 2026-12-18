import type { MessageEmbed } from '../../lib/types';

function ExternalLink({
  href,
  className,
  children,
}: {
  href: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
    >
      {children}
    </a>
  );
}

/** Discord-style embed cards on a webhook or bot message. */
export function MessageEmbeds({ embeds }: { embeds?: MessageEmbed[] }) {
  if (!embeds || embeds.length === 0) return null;
  return (
    <div className="mt-1.5 space-y-1.5">
      {embeds.map((embed, index) => {
        const accent = embed.color || '#5865f2';
        const fields = embed.fields ?? [];
        return (
          <article
            key={`${index}-${embed.title ?? embed.description ?? 'embed'}`}
            className="flex max-w-[560px] gap-3 rounded-[4px] border border-ink-900 bg-ink-850 p-3"
            style={{ borderLeft: `4px solid ${accent}` }}
          >
            <div className="min-w-0 flex-1">
              {embed.author ? (
                <div className="mb-1 flex items-center gap-2 text-[13px] font-medium text-[#dbdee1]">
                  {embed.author.iconUrl ? (
                    <img
                      src={embed.author.iconUrl}
                      alt=""
                      className="h-5 w-5 rounded-full object-cover"
                      loading="lazy"
                    />
                  ) : null}
                  {embed.author.url ? (
                    <ExternalLink href={embed.author.url} className="hover:underline">
                      {embed.author.name}
                    </ExternalLink>
                  ) : (
                    <span>{embed.author.name}</span>
                  )}
                </div>
              ) : null}
              {embed.title ? (
                <h3 className="text-[15px] font-semibold leading-snug text-white">
                  {embed.url ? (
                    <ExternalLink href={embed.url} className="hover:underline">
                      {embed.title}
                    </ExternalLink>
                  ) : (
                    embed.title
                  )}
                </h3>
              ) : null}
              {embed.description ? (
                <p className="mt-1 whitespace-pre-wrap break-words text-[14px] leading-[1.4] text-[#dbdee1]">
                  {embed.description}
                </p>
              ) : null}
              {fields.length > 0 ? (
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {fields.map((field, fieldIndex) => (
                    <div
                      key={`${fieldIndex}-${field.name}`}
                      className={field.inline ? '' : 'sm:col-span-2'}
                    >
                      <p className="text-[12px] font-semibold text-white">{field.name}</p>
                      <p className="whitespace-pre-wrap break-words text-[13px] leading-snug text-[#dbdee1]">
                        {field.value}
                      </p>
                    </div>
                  ))}
                </div>
              ) : null}
              {embed.image ? (
                <img
                  src={embed.image}
                  alt=""
                  loading="lazy"
                  className="mt-2 max-h-[300px] w-full rounded-[4px] object-contain"
                />
              ) : null}
              {embed.footer || embed.timestamp ? (
                <div className="mt-2 flex items-center gap-1.5 text-[11px] text-ink-400">
                  {embed.footer?.iconUrl ? (
                    <img
                      src={embed.footer.iconUrl}
                      alt=""
                      className="h-4 w-4 rounded-full object-cover"
                      loading="lazy"
                    />
                  ) : null}
                  {embed.footer?.text ? <span>{embed.footer.text}</span> : null}
                  {embed.timestamp ? (
                    <span>
                      {new Date(embed.timestamp).toLocaleString(undefined, {
                        dateStyle: 'medium',
                        timeStyle: 'short',
                      })}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
            {embed.thumbnail ? (
              <img
                src={embed.thumbnail}
                alt=""
                loading="lazy"
                className="h-16 w-16 shrink-0 rounded-[4px] object-cover"
              />
            ) : null}
          </article>
        );
      })}
    </div>
  );
}
