// The public server directory. Anyone can read this page without an account.
// A server appears here only when its owner lists it.

import { all, one } from './db.mjs';
import { PUBLIC_HOST } from './instance.mjs';
import { DIRECTORY_TAGS } from './directoryTags.mjs';
import { page } from './pages.mjs';

const HOST = PUBLIC_HOST;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function tagLabel(tag) {
  return tag.charAt(0).toUpperCase() + tag.slice(1);
}

const SERVER_SELECT = `
  SELECT g.id, g.name, g.icon_color, g.icon_media_id, g.directory_blurb,
         g.directory_tags, g.directory_official, g.directory_featured,
         (SELECT count(*)::int FROM guild_members m WHERE m.guild_id = g.id) AS member_count
    FROM guilds g`;

/** Every server whose owner opened it to the public, official ones first. */
export async function publicServers(limit = 60, tag = null) {
  return all(
    `${SERVER_SELECT}
      WHERE g.listed = TRUE AND g.directory_blocked = FALSE
        AND ($2::text IS NULL OR $2 = ANY(g.directory_tags))
      ORDER BY g.directory_official DESC, g.directory_featured DESC,
               member_count DESC, g.name ASC
      LIMIT $1`,
    [limit, tag],
  );
}

/** The official servers the home page pins, in the owner's order. */
export async function pinnedServers(limit = 4) {
  return all(
    `${SERVER_SELECT}
      WHERE g.listed = TRUE AND g.directory_blocked = FALSE AND g.directory_official = TRUE
      ORDER BY g.directory_featured DESC, member_count DESC, g.name ASC
      LIMIT $1`,
    [limit],
  );
}

/** One listed server, or null. Used by the server page. */
export async function publicServer(id) {
  const row = await one(
    `${SERVER_SELECT}
      WHERE g.id = $1 AND g.listed = TRUE AND g.directory_blocked = FALSE`,
    [id],
  );
  return row ?? null;
}

// One page serves every visit for a minute, so a burst of traffic costs one
// query. A change to a listing clears it on this machine at once.
let cached = { key: '', html: '', at: 0 };

export function forgetDirectory() {
  cached = { key: '', html: '', at: 0 };
}

export async function directoryHtml(tag = null) {
  const wanted = DIRECTORY_TAGS.includes(String(tag)) ? String(tag) : null;
  const key = wanted ?? '';
  if (!cached.html || cached.key !== key || Date.now() - cached.at > 60_000) {
    cached = {
      key,
      html: directoryPage(await publicServers(60, wanted), false, wanted),
      at: Date.now(),
    };
  }
  return cached.html;
}

const DIRECTORY_CSS = `
      .dir-grid {
        list-style: none; padding: 0; margin: 1.5rem 0;
        display: grid; gap: 0.9rem;
        grid-template-columns: repeat(auto-fill, minmax(19rem, 1fr));
      }
      .dir-card {
        display: flex; align-items: center; gap: 0.85rem;
        padding: 0.95rem 1rem; margin: 0;
        border: 1px solid #3f4147; border-radius: 14px; background: #2b2d31;
      }
      .dir-icon {
        width: 46px; height: 46px; border-radius: 13px; flex: none;
        display: grid; place-items: center; overflow: hidden;
        font-weight: 700; font-size: 1.1rem; color: #ffffff; text-decoration: none;
      }
      .dir-icon img { width: 100%; height: 100%; object-fit: cover; }
      .dir-main { min-width: 0; flex: 1; }
      .dir-main h2 { margin: 0; font-size: 1rem; line-height: 1.3; }
      .dir-main h2 a { color: #f8fafc; }
      .dir-main h2 a:hover { color: #a5b0ff; }
      .dir-check {
        display: inline-flex; align-items: center; justify-content: center;
        width: 16px; height: 16px; margin-left: 0.35rem; vertical-align: 2px;
        border-radius: 999px; background: #5865f2; color: #ffffff;
        font-size: 11px; font-weight: 800; line-height: 1;
      }
      .dir-blurb { margin: 0.15rem 0 0; font-size: 0.88rem; color: #94a3b8; }
      .dir-meta { margin: 0.3rem 0 0; font-size: 0.78rem; color: #64748b; }
      .dir-tags { margin: 0.35rem 0 0; display: flex; flex-wrap: wrap; gap: 0.3rem; }
      .dir-tag {
        font-size: 0.7rem; letter-spacing: 0.02em; text-transform: uppercase;
        color: #c9cdfb; border: 1px solid #3c45a5; border-radius: 999px;
        padding: 0.1rem 0.45rem; text-decoration: none;
      }
      .dir-tag.official { color: #ffffff; background: #5865f2; border-color: #5865f2; }
      .dir-join {
        flex: none; font-size: 0.85rem; font-weight: 600;
        color: #ffffff; background: #5865f2; border-radius: 999px;
        padding: 0.45rem 0.85rem; text-decoration: none;
      }
      .dir-join:hover { background: #7983f5; color: #ffffff; }
      .dir-filter { margin: 1.1rem 0 0; display: flex; flex-wrap: wrap; gap: 0.4rem; }
      .dir-filter a {
        font-size: 0.82rem; color: #94a3b8; text-decoration: none;
        border: 1px solid #3f4147; border-radius: 999px; padding: 0.25rem 0.7rem;
      }
      .dir-filter a:hover { color: #f8fafc; border-color: #404249; }
      .dir-filter a[aria-current='page'] { color: #ffffff; background: #5865f2; border-color: #5865f2; }
      .dir-empty {
        border: 1px dashed #404249; border-radius: 14px;
        padding: 1.25rem; margin: 1.5rem 0; color: #94a3b8;
      }
      .dir-empty p { margin: 0; }
      .dir-big { display: inline-block; margin-top: 0.4rem; }
      .dir-crumb { margin: 0 0 0.4rem; font-size: 0.85rem; }
`;

function badge(row) {
  return row.directory_official
    ? '<span class="dir-tag official">Official</span>'
    : '';
}

function officialCheck(row) {
  return row.directory_official
    ? '<span class="dir-check" role="img" aria-label="Official Cove server" title="Official Cove server">✓</span>'
    : '';
}

function tagChips(row, linkTags = false) {
  const tags = Array.isArray(row.directory_tags) ? row.directory_tags : [];
  if (!tags.length) return '';
  const chips = tags
    .filter((tag) => DIRECTORY_TAGS.includes(tag))
    .map((tag) =>
      linkTags
        ? `<a class="dir-tag" href="/servers?tag=${encodeURIComponent(tag)}">${escapeHtml(tagLabel(tag))}</a>`
        : `<span class="dir-tag">${escapeHtml(tagLabel(tag))}</span>`,
    )
    .join('');
  return chips;
}

function card(row) {
  const id = encodeURIComponent(row.id);
  const name = escapeHtml(row.name);
  const blurb = escapeHtml(row.directory_blurb ?? '');
  const color = /^#[0-9a-fA-F]{6}$/.test(row.icon_color) ? row.icon_color : '#5865f2';
  const count = Number(row.member_count) || 0;
  const icon = row.icon_media_id
    ? `<img src="/api/media/${encodeURIComponent(row.icon_media_id)}" alt="" loading="lazy" />`
    : escapeHtml(String(row.name ?? '?').slice(0, 1).toUpperCase());
  return `        <li class="dir-card">
          <a class="dir-icon" href="/app?join=${id}" style="background:${color}" tabindex="-1" aria-hidden="true">${icon}</a>
          <div class="dir-main">
            <h2><a href="/servers/${id}">${name}</a>${officialCheck(row)}</h2>
            <p class="dir-blurb">${blurb || 'No description yet.'}</p>
            <p class="dir-meta">${count} ${count === 1 ? 'member' : 'members'}</p>
            ${badge(row) || tagChips(row, true) ? `<p class="dir-tags">${badge(row)}${tagChips(row, true)}</p>` : ''}
          </div>
          <a class="dir-join" href="/app?join=${id}">Join</a>
        </li>`;
}

function filters(activeTag) {
  const all = `<a href="/servers"${activeTag ? '' : ' aria-current="page"'}>All</a>`;
  const rest = DIRECTORY_TAGS.map(
    (tag) =>
      `<a href="/servers?tag=${encodeURIComponent(tag)}"${
        activeTag === tag ? ' aria-current="page"' : ''
      }>${escapeHtml(tagLabel(tag))}</a>`,
  ).join('');
  return `      <nav class="dir-filter" aria-label="Filter servers by topic">${all}${rest}</nav>`;
}

/**
 * The written page. `unavailable` is a database that could not answer: show
 * the page with a note rather than a 500, so a visitor still learns what it is.
 */
export function directoryPage(servers, unavailable = false, activeTag = null) {
  const list =
    servers.length === 0
      ? ''
      : `      <ul class="dir-grid">\n${servers.map(card).join('\n')}\n      </ul>`;
  const empty = unavailable
    ? `      <div class="dir-empty">
        <p>The list cannot load right now. Try again in a minute.</p>
      </div>`
    : `      <div class="dir-empty">
        <p>${
          activeTag
            ? 'No server uses this tag yet. Try another topic, or All.'
            : 'No server is listed yet. Make a server, then list it from its settings.'
        }</p>
      </div>`;

  const body = `
      <h1>Find a Cove community</h1>
      <p class="lede">
        These servers are open. Their owners chose to show them here, so anyone with a
        free account can join. A server that is not on this page is private: it needs an
        invite code.
      </p>
${filters(activeTag)}
${servers.length ? list : empty}

      <h2>Run a server?</h2>
      <p>
        Open your server, then <strong>Server settings</strong>, <strong>Overview</strong>,
        and turn on <strong>List in the public directory</strong>. The listing shows the
        name, the icon, a short description, the tags you choose and the member count.
        Your channels and messages stay inside the server. Turn the setting off at any
        time and the server leaves this page.
      </p>

      <div class="card">
        <p>
          New here? <a href="/app?mode=register">Create a free account</a> at ${escapeHtml(HOST)},
          then pick a community above. To keep a group private, use an invite code instead.
        </p>
      </div>
`;

  return page({
    path: activeTag ? `/servers?tag=${encodeURIComponent(activeTag)}` : '/servers',
    title: 'Cove server directory — find a community to join',
    description:
      'Browse Cove servers that their owners opened to everyone. See the name, a short note, the tags and the member count, then join without an invite code.',
    body,
    css: DIRECTORY_CSS,
  });
}

/** One listed server, written as a page that a search engine can read. */
export function serverPage(row) {
  const id = encodeURIComponent(row.id);
  const name = escapeHtml(row.name);
  const blurb = escapeHtml(row.directory_blurb ?? '');
  const count = Number(row.member_count) || 0;
  const color = /^#[0-9a-fA-F]{6}$/.test(row.icon_color) ? row.icon_color : '#5865f2';
  const icon = row.icon_media_id
    ? `<img src="/api/media/${encodeURIComponent(row.icon_media_id)}" alt="" />`
    : escapeHtml(String(row.name ?? '?').slice(0, 1).toUpperCase());
  const body = `
      <p class="dir-crumb"><a href="/servers">All public servers</a></p>
      <div class="dir-card" style="max-width:34rem">
        <span class="dir-icon" style="background:${color}">${icon}</span>
        <div class="dir-main">
          <h1 style="margin:0;font-size:1.35rem">${name}${officialCheck(row)}</h1>
          <p class="dir-meta">${count} ${count === 1 ? 'member' : 'members'}${
            row.directory_official ? ' · Official Cove server' : ''
          }</p>
        </div>
      </div>
      <p class="lede">${blurb || 'The owner has not added a description yet.'}</p>
      ${tagChips(row, true) ? `<p class="dir-tags">${tagChips(row, true)}</p>` : ''}
      <p>
        <a class="dir-join dir-big" href="/app?join=${id}">Join ${name}</a>
      </p>
      <p>
        A free Cove account is needed. Joining opens the server, and you can leave it at
        any time. The listing shows the name, the icon, a short note and the member count.
        Channels and messages stay inside the server.
      </p>
      <p><a href="/servers">Find more communities</a></p>
`;

  return page({
    path: `/servers/${id}`,
    title: `${String(row.name).slice(0, 60)} — a Cove server`,
    description:
      (row.directory_blurb
        ? String(row.directory_blurb).slice(0, 150)
        : `Join ${String(row.name).slice(0, 60)} on Cove`) +
      ` ${count} ${count === 1 ? 'member' : 'members'}.`,
    body,
    css: DIRECTORY_CSS,
  });
}
