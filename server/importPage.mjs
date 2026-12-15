// The public /import page: how a Discord owner moves a server to Cove.
// Written on the server so a search engine reads it without JavaScript.
// It uses the shared public page chrome and stylesheet from pages.mjs.

import { page } from './pages.mjs';

const CSS = `
      .imp-grid {
        display: grid; gap: 0.9rem; margin: 1.5rem 0 0;
        grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
      }
      .imp-card {
        border: 1px solid #3f4147; border-radius: 14px; padding: 1rem 1.15rem;
        background: #2b2d31;
      }
      .imp-card h3 { margin: 0 0 0.4rem; font-size: 1rem; color: #f8fafc; }
      .imp-card p, .imp-card li { font-size: 0.92rem; color: #a9b8cb; }
      .imp-card ul { margin: 0.4rem 0 0; padding-left: 1.1rem; }
      .imp-card li { margin: 0.15rem 0; }
      .imp-yes { border-color: #3c45a5; }
      .imp-yes h3 { color: #a5b0ff; }
      .imp-no h3 { color: #fca5a5; }
      .imp-steps { counter-reset: step; list-style: none; padding: 0; margin: 1.2rem 0 0; }
      .imp-steps li {
        counter-increment: step; position: relative;
        margin: 0 0 0.75rem; padding: 0.85rem 1rem 0.85rem 3rem;
        border: 1px solid #3f4147; border-radius: 12px; background: #2b2d31;
      }
      .imp-steps li::before {
        content: counter(step);
        position: absolute; left: 0.85rem; top: 0.9rem;
        width: 1.45rem; height: 1.45rem; border-radius: 999px;
        display: grid; place-items: center;
        background: #5865f2; color: #ffffff;
        font-size: 0.8rem; font-weight: 700;
      }
      .imp-steps strong { color: #f8fafc; }
      .imp-steps p { margin: 0.15rem 0 0; font-size: 0.92rem; color: #a9b8cb; }
      .imp-note {
        border-left: 3px solid #f7b955; background: #1a160c;
        border-radius: 0 12px 12px 0; padding: 0.85rem 1rem; margin: 1.5rem 0;
        font-size: 0.92rem; color: #e8d9b5;
      }
      .imp-cta { margin: 1.8rem 0 0; display: flex; flex-wrap: wrap; gap: 0.6rem; }
      .imp-cta a {
        display: inline-block; border-radius: 999px; padding: 0.6rem 1.05rem;
        font-size: 0.95rem; font-weight: 650;
      }
      .imp-cta a.primary { background: #5865f2; color: #ffffff; }
      .imp-cta a.primary:hover { background: #7983f5; color: #ffffff; }
      .imp-cta a.secondary { border: 1px solid #404249; color: #dbe6f3; }
      .imp-cta a.secondary:hover { border-color: #5865f2; color: #c9cdfb; }
      .imp-faq h3 { margin: 1.4rem 0 0.25rem; font-size: 1rem; color: #f8fafc; }
      .imp-faq p { margin: 0.2rem 0 0; font-size: 0.94rem; }
    `;

const BODY = `
      <h1>Move a Discord server to Cove</h1>
      <p class="lede">
        Cove can read the shape of a Discord server and build it again: name, roles,
        categories, channels and topics. You keep control the whole time. Nothing changes in
        Discord, and the preview shows what will happen before Cove creates anything.
      </p>

      <div class="imp-grid">
        <div class="imp-card imp-yes">
          <h3>What comes over today</h3>
          <ul>
            <li>The server name and icon</li>
            <li>Roles, with their names and colours</li>
            <li>Categories, in their order</li>
            <li>Text channels and voice rooms</li>
            <li>Channel topics</li>
          </ul>
        </div>
        <div class="imp-card imp-no">
          <h3>What does not come over yet</h3>
          <ul>
            <li>Members and their accounts</li>
            <li>Message history</li>
            <li>Reactions, threads and pins</li>
            <li>Bots, emoji and stickers</li>
            <li>Webhooks and audit logs</li>
          </ul>
        </div>
      </div>

      <p style="margin-top:1rem">
        People join the new server with their own Cove account. Cove never makes an account for
        someone else, and it never copies another person's password. Message history is planned,
        not shipped: this page will say so when it is ready.
      </p>

      <h2>Before you start</h2>
      <p>
        You need to be the owner of the Discord server, or have permission to add a bot. The import
        uses a Discord bot token that you make for this one job. Cove holds the token only for the
        request and does not save it. You can remove the bot as soon as the import ends.
      </p>

      <h2>Six steps</h2>
      <ol class="imp-steps">
        <li>
          <strong>Make a Discord bot application.</strong>
          <p>
            Open the Discord Developer Portal, choose <em>New Application</em>, then <em>Bot</em>,
            and copy its token. Keep the token private while you work.
          </p>
        </li>
        <li>
          <strong>Add the bot to your server.</strong>
          <p>
            Give it <em>View Channels</em>, so it can list the categories, channels and roles it
            can see. The import only reads; it never changes your Discord server.
          </p>
        </li>
        <li>
          <strong>Copy the server ID.</strong>
          <p>
            In Discord, turn on Developer Mode, right-click the server name and choose
            <em>Copy Server ID</em>. The number has 17 to 20 digits.
          </p>
        </li>
        <li>
          <strong>Open Cove and choose the import.</strong>
          <p>
            Sign in, then choose <em>Create a server</em> and the tab
            <em>Import from Discord</em>. Paste the server ID and the bot token.
          </p>
        </li>
        <li>
          <strong>Read the preview.</strong>
          <p>
            Cove shows the counts of categories, channels and roles, plus a list of things it will
            skip. Nothing has been created at this point.
          </p>
        </li>
        <li>
          <strong>Import, then remove the bot.</strong>
          <p>
            Press <em>Import server</em>. When it finishes, remove the bot from your Discord
            server and delete its token in the Developer Portal.
          </p>
        </li>
      </ol>

      <div class="imp-note">
        <strong>Good to know.</strong> Discord rate limits apply, so a large server takes longer.
        Cove allows 20 custom roles per server, so extra Discord roles are merged or skipped and
        the         preview names them. Channels the bot cannot see are skipped. Each import makes a new
        server; run the preview again before a second import.
      </div>

      <h2>After the import</h2>
      <p>
        You are the owner of the new server. Invite people with a link, pick the channels to keep,
        and set roles and permissions. The public directory is off by default: list the server only
        if you want anyone to find it and join. You can turn the listing off again at any time.
      </p>

      <div class="imp-cta">
        <a class="primary" href="/app?mode=register">Create a free account</a>
        <a class="secondary" href="/app">Sign in and import</a>
        <a class="secondary" href="/faq">Read the questions</a>
      </div>

      <div class="imp-faq">
        <h2>Questions</h2>
        <h3>Does Cove read private channels?</h3>
        <p>
          Only the channels the bot is allowed to see. A private channel the bot cannot view is
          skipped, and the preview says how many channels it found.
        </p>
        <h3>Is my Discord bot token saved?</h3>
        <p>
          No. Cove uses it for that one request and does not write it to the database or the logs.
          Remove the bot afterwards; the token then has no use.
        </p>
        <h3>Can I move my old messages?</h3>
        <p>
          Not yet. Discord does not offer a full export of another person's messages, so message
          history needs a different, slower path. Cove will add it only when it can do so honestly.
        </p>
        <h3>What if the import stops?</h3>
        <p>
          The server is created in one step. If the import fails before that, nothing is left
          behind. If it fails after, you get a server with the structure that was written, and you
          can delete it and try again.
        </p>
      </div>

      <p style="margin-top:2rem">
        Want to see what people already share? Browse the <a href="/servers">public servers</a> or
        read <a href="/about">what Cove is</a>.
      </p>
    `;

/** The public import guide, ready to send as HTML. */
export function importPage() {
  return page({
    title: 'Import a Discord server into Cove',
    description:
      'Move a Discord server to Cove: name, icon, roles, categories, channels and topics. Read the six steps, what does not come over yet, and the limits before you start.',
    path: '/import',
    body: BODY,
    css: CSS,
  });
}
