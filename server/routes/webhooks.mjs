// Webhooks: managers make token URLs, external services post with them.
import crypto from 'node:crypto';
import { all, one, run } from '../db.mjs';
import { guildAccess, channelAccess, BITS } from '../perms.mjs';
import { adminNeedsTwoFactor } from './guilds/shared.mjs';
import { broadcastChannel } from '../hub.mjs';
import { publicUser } from '../public.mjs';
import { deliverChannelMentions } from '../channelDelivery.mjs';
import { cleanUrl, sanitizeEmbeds } from '../embeds.mjs';
import { enforceAutoMod } from '../automod.mjs';
import { needsScreening } from '../screening.mjs';
import { withMessageMedia } from '../messagePage.mjs';
import { fail } from '../api/http.mjs';

const MAX_WEBHOOKS = 10;
const TOKEN_RE = /^[A-Za-z0-9_-]{24,128}$/;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function sameHash(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function cleanLine(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function webhookView(row) {
  return {
    id: row.id,
    name: row.name,
    channelId: row.channel_id,
    channelName: row.channel_name ?? null,
    createdAt: Number(row.created_at),
  };
}

export function addWebhookRoutes(router, deps) {
  const { requireAuth, rateLimit, now, auditLog } = deps;

  async function manager(guildId, user, res) {
    const access = await guildAccess(guildId, user.id, 'manageGuild');
    if (!access.ok) {
      fail(res, access.status, access.error);
      return null;
    }
    const blocked = await adminNeedsTwoFactor(guildId, access, user);
    if (blocked) {
      fail(res, 403, blocked);
      return null;
    }
    return access;
  }

  router.get('/guilds/:guildId/webhooks', requireAuth, async (req, res) => {
    if (!(await manager(req.params.guildId, req.user, res))) return;
    const rows = await all(
      `SELECT w.*, c.name AS channel_name
         FROM webhooks w JOIN channels c ON c.id = w.channel_id
        WHERE w.guild_id = $1 ORDER BY w.created_at ASC`,
      [req.params.guildId],
    );
    res.json({ webhooks: rows.map(webhookView) });
  });

  router.post('/guilds/:guildId/webhooks', requireAuth, async (req, res) => {
    if (!rateLimit(`webhook-create:${req.user.id}`, 20, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    if (!(await manager(req.params.guildId, req.user, res))) return;
    const name = cleanLine(req.body?.name, 80);
    if (name.length < 1) return fail(res, 400, 'Give the webhook a name.');
    const channelId = String(req.body?.channelId ?? '').trim();
    if (!deps.UUID.test(channelId)) return fail(res, 400, 'Pick a text channel.');
    const channel = await one(
      "SELECT id, name, type FROM channels WHERE id = $1 AND guild_id = $2",
      [channelId, req.params.guildId],
    );
    if (!channel || channel.type !== 'text') {
      return fail(res, 400, 'Webhooks can only post in text channels.');
    }
    const count = await one('SELECT count(*)::int AS n FROM webhooks WHERE guild_id = $1', [
      req.params.guildId,
    ]);
    if ((count?.n ?? 0) >= MAX_WEBHOOKS) {
      return fail(res, 400, `A server can hold ${MAX_WEBHOOKS} webhooks. Remove one first.`);
    }
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString('base64url');
    const createdAt = now();
    await run(
      `INSERT INTO webhooks (id, guild_id, channel_id, name, token_hash, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, req.params.guildId, channelId, name, hashToken(token), req.user.id, createdAt],
    );
    await auditLog(req.params.guildId, req.user.id, 'webhook_create', id, name, channel.name);
    const row = {
      id,
      name,
      channel_id: channelId,
      channel_name: channel.name,
      created_at: createdAt,
    };
    res.status(201).json({
      webhook: webhookView(row),
      url: `/api/webhooks/${id}/${token}`,
    });
  });

  router.post('/guilds/:guildId/webhooks/:webhookId/rotate', requireAuth, async (req, res) => {
    if (!(await manager(req.params.guildId, req.user, res))) return;
    const row = await one(
      'SELECT * FROM webhooks WHERE id = $1 AND guild_id = $2',
      [req.params.webhookId, req.params.guildId],
    );
    if (!row) return fail(res, 404, 'Webhook not found.');
    const token = crypto.randomBytes(24).toString('base64url');
    await run('UPDATE webhooks SET token_hash = $1 WHERE id = $2', [hashToken(token), row.id]);
    await auditLog(req.params.guildId, req.user.id, 'webhook_token', row.id, row.name);
    res.json({ url: `/api/webhooks/${row.id}/${token}` });
  });

  router.delete('/guilds/:guildId/webhooks/:webhookId', requireAuth, async (req, res) => {
    if (!(await manager(req.params.guildId, req.user, res))) return;
    const row = await one(
      'SELECT id, name FROM webhooks WHERE id = $1 AND guild_id = $2',
      [req.params.webhookId, req.params.guildId],
    );
    if (!row) return fail(res, 404, 'Webhook not found.');
    await run('DELETE FROM webhooks WHERE id = $1', [row.id]);
    await auditLog(req.params.guildId, req.user.id, 'webhook_delete', row.id, row.name);
    res.json({ ok: true });
  });

  // External callers use the URL token as the key. No session is needed.
  async function loadWebhook(req, res) {
    const webhookId = String(req.params.webhookId ?? '');
    const token = String(req.params.token ?? '');
    if (!deps.UUID.test(webhookId) || !TOKEN_RE.test(token)) {
      fail(res, 404, 'Webhook not found.');
      return null;
    }
    const webhook = await one(
      `SELECT w.*, c.name AS channel_name, c.type AS channel_type,
              g.owner_id AS guild_owner_id
         FROM webhooks w
         JOIN channels c ON c.id = w.channel_id
         JOIN guilds g ON g.id = w.guild_id
        WHERE w.id = $1`,
      [webhookId],
    );
    if (!webhook || !sameHash(webhook.token_hash, hashToken(token))) {
      fail(res, 404, 'Webhook not found.');
      return null;
    }
    if (webhook.channel_type !== 'text') {
      fail(res, 409, 'This webhook channel is not a text channel.');
      return null;
    }
    return webhook;
  }

  // The webhook acts with the rights of its maker, or the owner if that
  // account has left the server.
  async function webhookSender(webhook, content) {
    let actorId = webhook.guild_owner_id;
    if (webhook.created_by) {
      const maker = await one(
        'SELECT 1 AS ok FROM guild_members WHERE guild_id = $1 AND user_id = $2',
        [webhook.guild_id, webhook.created_by],
      );
      if (maker) actorId = webhook.created_by;
    }
    const access = await channelAccess(webhook.channel_id, webhook.guild_id, actorId, 'sendMessages');
    if (!access.ok) return { status: 403, error: 'This webhook cannot post in that channel.' };
    if (/@(everyone|here)\b/i.test(content) && (access.bits & BITS.mentionEveryone) === 0) {
      return { status: 403, error: 'This webhook cannot ping everyone in this server.' };
    }
    const timedOut = await one(
      'SELECT 1 AS n FROM guild_timeouts WHERE guild_id = $1 AND user_id = $2 AND until > $3 LIMIT 1',
      [webhook.guild_id, actorId, now()],
    );
    if (timedOut) return { status: 403, error: 'This webhook is timed out in that server.' };
    const actor = await one('SELECT * FROM users WHERE id = $1', [actorId]);
    if (!actor) return { status: 404, error: 'Webhook owner not found.' };
    return { actorId, actor };
  }

  router.post('/webhooks/:webhookId/:token', async (req, res) => {
    const webhookId = String(req.params.webhookId ?? '');
    if (!deps.UUID.test(webhookId)) return fail(res, 404, 'Webhook not found.');
    if (!rateLimit(`webhook:${webhookId}`, 30, 10_000)) {
      return fail(res, 429, 'This webhook is posting too fast.');
    }
    const webhook = await loadWebhook(req, res);
    if (!webhook) return;
    const rawContent = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    const content = rawContent.slice(0, 2000);
    if (rawContent.length > 2000) return fail(res, 400, 'Webhook content can be up to 2000 characters.');
    const parsed = sanitizeEmbeds(req.body?.embeds);
    if (parsed.error) return fail(res, 400, parsed.error);
    const embeds = parsed.embeds;
    if (!content && embeds.length === 0) {
      return fail(res, 400, 'Send content or an embed.');
    }
    const overrideName = cleanLine(req.body?.username, 80);
    const displayName = overrideName || webhook.name;
    const avatar = cleanUrl(req.body?.avatar_url ?? req.body?.avatarUrl, 512);

    const sender = await webhookSender(webhook, content);
    if (sender.error) return fail(res, sender.status, sender.error);
    const { actorId, actor } = sender;

    const id = crypto.randomUUID();
    const createdAt = now();
    const embedsJson = JSON.stringify(embeds);
    await run(
      `INSERT INTO messages
         (id, channel_id, author_id, content, created_at, embeds, webhook_name, webhook_avatar_url, webhook_id)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
      [id, webhook.channel_id, actorId, content, createdAt, embedsJson, displayName, avatar, webhook.id],
    );
    const message = deps.shapeMessage(
      {
        id,
        channel_id: webhook.channel_id,
        author_id: actorId,
        content,
        created_at: createdAt,
        embeds,
        webhook_name: displayName,
        webhook_avatar_url: avatar,
      },
      [],
      {},
    );
    await broadcastChannel(webhook.channel_id, webhook.guild_id, {
      type: 'message:create',
      message,
      author: publicUser(actor),
    });
    if (content) {
      void deliverChannelMentions({
        channel: {
          id: webhook.channel_id,
          guild_id: webhook.guild_id,
          name: webhook.channel_name,
          type: 'text',
        },
        author: { id: actorId, username: actor.username, displayName },
        messageId: id,
        content,
        at: createdAt,
      }).catch(() => undefined);
    }
    res.status(201).json({ message });
  });

  // Edit one message that this webhook posted. The token must match the
  // webhook, and the message must still belong to it.
  router.patch('/webhooks/:webhookId/:token/messages/:messageId', async (req, res) => {
    const webhookId = String(req.params.webhookId ?? '');
    if (!deps.UUID.test(req.params.messageId ?? '')) return fail(res, 404, 'Message not found.');
    if (!rateLimit(`webhook-edit:${webhookId}`, 60, 10_000)) {
      return fail(res, 429, 'This webhook is editing too fast.');
    }
    const webhook = await loadWebhook(req, res);
    if (!webhook) return;
    const row = await one(
      'SELECT * FROM messages WHERE id = $1 AND channel_id = $2 AND webhook_id = $3',
      [req.params.messageId, webhook.channel_id, webhook.id],
    );
    if (!row) return fail(res, 404, 'Message not found.');

    let content = row.content;
    if (req.body?.content !== undefined) {
      if (typeof req.body.content !== 'string') {
        return fail(res, 400, 'Webhook content must be text.');
      }
      const rawContent = req.body.content.trim();
      if (rawContent.length > 2000) {
        return fail(res, 400, 'Webhook content can be up to 2000 characters.');
      }
      content = rawContent;
    }
    let embeds = Array.isArray(row.embeds) ? row.embeds : [];
    if (req.body?.embeds !== undefined) {
      const parsed = sanitizeEmbeds(req.body.embeds);
      if (parsed.error) return fail(res, 400, parsed.error);
      embeds = parsed.embeds;
    }
    if (!content && embeds.length === 0) {
      return fail(res, 400, 'Send content or an embed.');
    }
    const sender = await webhookSender(webhook, content);
    if (sender.error) return fail(res, sender.status, sender.error);
    if (await needsScreening(webhook.guild_id, sender.actorId)) {
      return fail(res, 403, 'Accept the server rules before editing messages.');
    }
    const verdict = await enforceAutoMod({
      channel: { id: webhook.channel_id, guild_id: webhook.guild_id },
      user: {
        ...sender.actor,
        is_bot: sender.actor.is_bot === true || sender.actor.isBot === true,
      },
      content,
    });
    if (verdict) return fail(res, verdict.status, verdict.error);

    const edited = now();
    await run('UPDATE messages SET content = $1, embeds = $2::jsonb, edited_at = $3 WHERE id = $4', [
      content,
      JSON.stringify(embeds),
      edited,
      row.id,
    ]);
    const updatedRow = {
      ...row,
      content,
      embeds,
      edited_at: edited,
      webhook_name: row.webhook_name ?? webhook.name,
    };
    await withMessageMedia([updatedRow], deps.mediaTypes);
    const [reactions, info] = await Promise.all([
      deps.reactionsFor([row.id]),
      deps.replyInfoFor([updatedRow]),
    ]);
    const message = deps.shapeMessage(updatedRow, reactions.get(row.id), info(updatedRow));
    await broadcastChannel(webhook.channel_id, webhook.guild_id, {
      type: 'message:update',
      message,
    });
    res.json({ message });
  });

  router.delete('/webhooks/:webhookId/:token/messages/:messageId', async (req, res) => {
    const webhookId = String(req.params.webhookId ?? '');
    if (!deps.UUID.test(req.params.messageId ?? '')) return fail(res, 404, 'Message not found.');
    if (!rateLimit(`webhook-delete:${webhookId}`, 60, 10_000)) {
      return fail(res, 429, 'This webhook is deleting too fast.');
    }
    const webhook = await loadWebhook(req, res);
    if (!webhook) return;
    const row = await one(
      'SELECT id FROM messages WHERE id = $1 AND channel_id = $2 AND webhook_id = $3',
      [req.params.messageId, webhook.channel_id, webhook.id],
    );
    if (!row) return fail(res, 404, 'Message not found.');
    await run('DELETE FROM messages WHERE id = $1', [row.id]);
    const newest = await one(
      'SELECT COALESCE(max(created_at), 0) AS at FROM messages WHERE channel_id = $1',
      [webhook.channel_id],
    );
    await broadcastChannel(webhook.channel_id, webhook.guild_id, {
      type: 'message:delete',
      messageId: row.id,
      channelId: webhook.channel_id,
      latestAt: Number(newest?.at ?? 0),
    });
    res.json({ ok: true });
  });
}
