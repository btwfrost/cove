// The public server directory. Anyone can read this page without an account.
// A server appears here only when its owner lists it.

import { all } from './db.mjs';
import { PUBLIC_HOST } from './instance.mjs';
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

/** Every server whose owner opened it to the public, largest first. */
export async function publicServers(limit = 60) {
  return all(
    `SELECT g.id, g.name, g.icon_color, g.icon_media_id, g.directory_blurb,
            (SELECT count(*)::int FROM guild_members m WHERE m.guild_id = g.id) AS member_count
       FROM guilds g
      WHERE g.listed = TRUE AND g.directory_blocked = FALSE
      ORDER BY member_count DESC, g.name ASC
      LIMIT $1`,
    [limit],
  );
}

// One page serves every visit for a minute, so a burst of traffic costs one
// query. A change to a listing clears it on this machine at once.
let cached = { html: '', at: 0 };

export function forgetDirectory() {
  cached = { html: '', at: 0 };
}

export async function directoryHtml() {
  if (!cached.html || Date.now() - cached.at > 60_000) {
    cached = { html: directoryPage(await publicServers()), at: Date.now() };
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
        border: 1px solid #1b2433; border-radius: 14px; background: #0e131d;
      }
      .dir-icon {
        width: 46px; height: 46px; border-radius: 13px; flex: none;
        display: grid; place-items: center; overflow: hidden;
        font-weight: 700; font-size: 1.1rem; color: #06121a; text-decoration: none;
      }
      .dir-icon img { width: 100%; height: 100%; object-fit: cover; }
      .dir-main { min-width: 0; flex: 1; }
      .dir-main h2 { margin: 0; font-size: 1rem; line-height: 1.3; }
      .dir-main h2 a { color: #f8fafc; }
      .dir-main h2 a:hover { color: #5eead4; }
      .dir-blurb { margin: 0.15rem 0 0; font-size: 0.88rem; color: #94a3b8; }
      .dir-meta { margin: 0.3rem 0 0; font-size: 0.78rem; color: #64748b; }
      .dir-join {
        flex: none; font-size: 0.85rem; font-weight: 600;
        color: #05221b; background: #3ee0bb; border-radius: 999px;
        padding: 0.45rem 0.85rem; text-decoration: none;
      }
      .dir-join:hover { background: #6ceacb; color: #05221b; }
      .dir-empty {
        border: 1px dashed #263248; border-radius: 14px;
        padding: 1.25rem; margin: 1.5rem 0; color: #94a3b8;
      }
      .dir-empty p { margin: 0; }
    `;

function card(row) {
  const id = encodeURIComponent(row.id);
  const name = escapeHtml(row.name);
  const blurb = escapeHtml(row.directory_blurb ?? '');
  const color = /^#[0-9a-fA-F]{6}$/.test(row.icon_color) ? row.icon_color : '#3ee0bb';
  const count = Number(row.member_count) || 0;
  const icon = row.icon_media_id
    ? `<img src="/api/media/${encodeURIComponent(row.icon_media_id)}" alt="" loading="lazy" />`
    : escapeHtml(String(row.name ?? '?').slice(0, 1).toUpperCase());
  return `        <li class="dir-card">
          <a class="dir-icon" href="/app?join=${id}" style="background:${color}" tabindex="-1" aria-hidden="true">${icon}</a>
          <div class="dir-main">
            <h2><a href="/app?join=${id}">${name}</a></h2>
            ${blurb ? `<p class="dir-blurb">${blurb}</p>` : ''}
            <p class="dir-meta">${count} ${count === 1 ? 'member' : 'members'}</p>
          </div>
          <a class="dir-join" href="/app?join=${id}">Join</a>
        </li>`;
}

/**
 * The written page. `unavailable` is a database that could not answer: show
 * the page with a note rather than a 500, so a visitor still learns what it is.
 */
export function directoryPage(servers, unavailable = false) {
  const list =
    servers.length === 0
      ? ''
      : `      <ul class="dir-grid">\n${servers.map(card).join('\n')}\n      </ul>`;
  const empty = unavailable
    ? `      <div class="dir-empty">
        <p>The list cannot load right now. Try again in a minute.</p>
      </div>`
    : `      <div class="dir-empty">
        <p>No server is listed yet. Make a server, then list it from its settings.</p>
      </div>`;

  const body = `
      <h1>Find a Cove community</h1>
      <p class="lede">
        These servers are open. Their owners chose to show them here, so anyone with a
        free account can join. A server that is not on this page is private: it needs an
        invite code.
      </p>
${servers.length ? list : empty}

      <h2>Run a server?</h2>
      <p>
        Open your server, then <strong>Server settings</strong>, <strong>Overview</strong>,
        and turn on <strong>List in the public directory</strong>. The listing shows the
        name, the icon, a short description and the member count. Your channels and
        messages stay inside the server. Turn the setting off at any time and the server
        leaves this page.
      </p>

      <div class="card">
        <p>
          New here? <a href="/app?mode=register">Create a free account</a> at ${escapeHtml(HOST)},
          then pick a community above. To keep a group private, use an invite code instead.
        </p>
      </div>
`;

  return page({
    path: '/servers',
    title: 'Cove server directory — find a community to join',
    description:
      'Browse Cove servers that their owners opened to everyone. See the name, a short note and the member count, then join without an invite code.',
    body,
    css: DIRECTORY_CSS,
  });
}
