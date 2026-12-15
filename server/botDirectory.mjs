// The public list of bots. Written on the server so a search engine can read it
// without running the app.
import { all } from './db.mjs';
import { page } from './pages.mjs';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CSS = `
      .bot-grid {
        list-style: none; padding: 0; margin: 1.5rem 0;
        display: grid; gap: 0.9rem;
        grid-template-columns: repeat(auto-fill, minmax(20rem, 1fr));
      }
      .bot-card {
        display: flex; align-items: flex-start; gap: 0.85rem;
        padding: 1rem; margin: 0;
        border: 1px solid #3f4147; border-radius: 14px; background: #2b2d31;
      }
      .bot-avatar {
        width: 44px; height: 44px; border-radius: 50%; flex: none;
        display: grid; place-items: center; overflow: hidden;
        font-weight: 700; color: #ffffff;
      }
      .bot-avatar img { width: 100%; height: 100%; object-fit: cover; }
      .bot-main { min-width: 0; }
      .bot-main h2 { margin: 0; font-size: 1rem; line-height: 1.3; color: #f8fafc; }
      .bot-handle { margin: 0.1rem 0 0; font-size: 0.78rem; color: #64748b; }
      .bot-text { margin: 0.4rem 0 0; font-size: 0.9rem; color: #94a3b8; }
      .bot-empty {
        border: 1px dashed #404249; border-radius: 14px;
        padding: 1.25rem; margin: 1.5rem 0; color: #94a3b8;
      }
      .bot-empty p { margin: 0; }
    `;

function card(row) {
  const name = escapeHtml(row.display_name);
  const avatar = row.avatar_media_id
    ? `<img src="/api/media/${encodeURIComponent(row.avatar_media_id)}" alt="" loading="lazy" />`
    : escapeHtml(String(row.display_name ?? '?').slice(0, 1).toUpperCase());
  const color = /^#[0-9a-fA-F]{6}$/.test(row.avatar_color) ? row.avatar_color : '#5865f2';
  return `        <li class="bot-card">
          <span class="bot-avatar" style="background:${color}">${avatar}</span>
          <div class="bot-main">
            <h2>${name}</h2>
            <p class="bot-handle">@${escapeHtml(row.username)}</p>
            <p class="bot-text">${escapeHtml(row.description)}</p>
          </div>
        </li>`;
}

export async function botDirectoryHtml() {
  let rows = [];
  let unavailable = false;
  try {
    rows = await all(
      `SELECT b.description, u.username, u.display_name, u.avatar_color, u.avatar_media_id
         FROM bots b JOIN users u ON u.id = b.user_id
        WHERE b.listed = TRUE
        ORDER BY b.created_at DESC
        LIMIT 60`,
    );
  } catch {
    unavailable = true;
  }

  const list = rows.length
    ? `      <ul class="bot-grid">\n${rows.map(card).join('\n')}\n      </ul>`
    : `      <div class="bot-empty">
        <p>${
          unavailable
            ? 'The list cannot load right now. Try again in a minute.'
            : 'No bot is listed yet. A bot owner can publish one from the bots page.'
        }</p>
      </div>`;

  const body = `
      <h1>Bot directory</h1>
      <p class="lede">
        Bots that their owners chose to show. A bot is its own account: it reads and
        writes messages with a token, and the person who runs it is responsible for it.
      </p>
${list}

      <h2>Publish your bot</h2>
      <p>
        Open <a href="/bots">the bots page</a>, pick a bot, and write a short description.
        Then turn on <strong>List in the public directory</strong>. You can turn it off at
        any time. The listing shows the name, the handle and the description, never a
        token or a server.
      </p>

      <div class="card">
        <p>
          Make something useful for a small group? <a href="/bots">Read how bots work</a>
          and publish it here. Server owners add a bot from their own server settings.
        </p>
      </div>
`;

  return page({
    path: '/bots/directory',
    title: 'Cove bot directory — bots for your server',
    description:
      'Bots that their owners publish for Cove. Read what each one does, then add it from your server.',
    body,
    css: CSS,
  });
}
