import crypto from 'node:crypto';
import { all, one, run } from '../../db.mjs';
import { readToken, userByToken } from '../../auth.mjs';
import { saveMedia } from '../../mediaStore.mjs';
import { getObject } from '../../r2.mjs';
import { planUploadBytes } from '../../billing.mjs';
import { channelAccess } from '../../perms.mjs';
import { imageSize } from '../../api/media.mjs';
import { MAX_SOUND_SECONDS, audioSeconds, soundWithinLimit } from '../../audioDuration.mjs';

const SERVER_ASSET_TABLES = {
  emoji: 'guild_emojis',
  sticker: 'guild_stickers',
  sound: 'guild_sounds',
};

/** Uploads and private/public media reads. */
export function registerMediaRoutes(router, express, deps) {
  const {
    requireAuth,
    fail,
    rateLimit,
    now,
    imageMime,
    videoMime,
    audioMime,
    UUID,
    IMAGE_KINDS,
    MAX_IMAGE,
    MAX_VIDEO,
  } = deps;

  const chatMedia = (kind) => kind === 'message' || kind === 'video' || kind === 'file';

  /** The exact byte cap for one upload kind and plan, checked before reading. */
  function mediaCap(kind, plan) {
    const chatLimit = chatMedia(kind) ? planUploadBytes(plan) : MAX_IMAGE;
    const limitMb = Math.round(chatLimit / (1024 * 1024));
    if (kind === 'emoji') return { bytes: 512 * 1024, error: 'Keep an emoji under 512 KB.' };
    if (kind === 'sticker') return { bytes: 1024 * 1024, error: 'Keep a sticker under 1 MB.' };
    if (kind === 'sound') return { bytes: 1024 * 1024, error: 'Keep a sound under 1 MB.' };
    if (kind === 'video') {
      return {
        bytes: Math.min(MAX_VIDEO, chatLimit),
        error: `That video is too large. Keep it under ${Math.min(8, limitMb)} MB.`,
      };
    }
    if (kind === 'file') {
      return { bytes: chatLimit, error: `That file is too large. Keep it under ${limitMb} MB.` };
    }
    return { bytes: chatLimit, error: `That image is too large. Keep it under ${limitMb} MB.` };
  }

  /** A download name that cannot break the header or the file system. */
  function attachmentHeader(name) {
    const clean = String(name ?? 'file')
      .replace(/[\r\n"\\/]/g, '')
      .trim()
      .slice(0, 120) || 'file';
    const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
  }

  // Raw image bytes, not JSON: the body limit here is only for this route.
  router.post(
    '/media',
    requireAuth,
    // Check the budget, kind and size cap BEFORE reading any bytes. The raw
    // reader then uses the exact cap for this account and this kind.
    (req, res, next) => {
      if (!rateLimit(`media:${req.user.id}`, 20, 60 * 60_000)) {
        return fail(res, 429, 'Too many uploads. Try again later.');
      }
      const kind = String(req.query.kind ?? '');
      if (!IMAGE_KINDS.has(kind)) {
        return fail(
          res,
          400,
          'Pick avatar, banner, icon, background, message, video, file, emoji, sticker or sound.',
        );
      }
      const limit = mediaCap(kind, req.user.plan);
      const stated = Number(req.headers['content-length'] ?? 0);
      if (Number.isFinite(stated) && stated > limit.bytes) {
        return fail(res, 413, limit.error);
      }
      req.mediaKind = kind;
      return express.raw({ type: () => true, limit: limit.bytes })(req, res, (error) => {
        if (!error) return next();
        if (error?.type === 'entity.too.large' || error?.status === 413) {
          return fail(res, 413, limit.error);
        }
        return next(error);
      });
    },
    async (req, res) => {
      const kind = req.mediaKind ?? String(req.query.kind ?? '');
      const body = Buffer.isBuffer(req.body) ? req.body : null;
      if (!body || body.length === 0) return fail(res, 400, 'Send a file.');

      // A chat picture or file follows the plan. A profile picture or a server
      // icon keeps the free limit, so a paid account cannot store a 30 MB face.
      const chatLimit = chatMedia(kind) ? planUploadBytes(req.user.plan) : MAX_IMAGE;
      const limitMb = Math.round(chatLimit / (1024 * 1024));

      // The bytes decide the type, never the file name.
      if (kind === 'video') {
        if (body.length > Math.min(MAX_VIDEO, chatLimit)) {
          return fail(res, 413, `That video is too large. Keep it under ${Math.min(8, limitMb)} MB.`);
        }
        const mime = videoMime(body);
        if (!mime) return fail(res, 415, 'Use an MP4 or WebM video.');
        const id = crypto.randomUUID();
        await saveMedia({ id, ownerId: req.user.id, kind, mime, bytes: body, createdAt: now() });
        res.status(201).json({ media: { id, url: `/api/media/${id}`, mime } });
        return;
      }

      // A custom emoji is small on purpose: it sits in a line of text, and a
      // server can hold many of them.
      if (kind === 'emoji') {
        if (body.length > 512 * 1024) {
          return fail(res, 413, 'Keep an emoji under 512 KB.');
        }
        const mime = imageMime(body);
        if (!mime) return fail(res, 415, 'Use a PNG, JPEG, WebP or GIF image.');
        const id = crypto.randomUUID();
        await saveMedia({ id, ownerId: req.user.id, kind, mime, bytes: body, createdAt: now() });
        res.status(201).json({ media: { id, url: `/api/media/${id}`, mime } });
        return;
      }

      // A sticker sits in the chat as a big picture. It stays small so a
      // server can keep many of them.
      if (kind === 'sticker') {
        if (body.length > 1024 * 1024) {
          return fail(res, 413, 'Keep a sticker under 1 MB.');
        }
        const mime = imageMime(body);
        if (!mime) return fail(res, 415, 'Use a PNG, JPEG, WebP or GIF picture.');
        const size = imageSize(body);
        if (!size || size.width < 1 || size.height < 1) {
          return fail(res, 400, 'That sticker picture could not be read.');
        }
        if (size.width > 512 || size.height > 512) {
          return fail(res, 400, 'Keep a sticker up to 512 by 512 pixels.');
        }
        const id = crypto.randomUUID();
        await saveMedia({ id, ownerId: req.user.id, kind, mime, bytes: body, createdAt: now() });
        res.status(201).json({ media: { id, url: `/api/media/${id}`, mime } });
        return;
      }

      // A soundboard sound is a short audio clip. The bytes decide the type,
      // and the container header decides the length. The browser check is
      // only a hint; the server never trusts it.
      if (kind === 'sound') {
        if (body.length > 1024 * 1024) {
          return fail(res, 413, 'Keep a sound under 1 MB.');
        }
        const mime = audioMime(body);
        if (!mime) {
          return fail(res, 415, 'Use an MP3, OGG, WAV, M4A, WebM or FLAC sound.');
        }
        const seconds = audioSeconds(body);
        if (seconds === null) {
          return fail(res, 400, 'That sound could not be read. Use a short clip in a common audio format.');
        }
        if (!soundWithinLimit(seconds)) {
          return fail(res, 400, `Keep sounds to ${MAX_SOUND_SECONDS} seconds or less.`);
        }
        const id = crypto.randomUUID();
        await saveMedia({ id, ownerId: req.user.id, kind, mime, bytes: body, createdAt: now() });
        res.status(201).json({ media: { id, url: `/api/media/${id}`, mime } });
        return;
      }

      if (kind === 'file') {
        if (body.length > chatLimit) {
          return fail(res, 413, `That file is too large. Keep it under ${limitMb} MB.`);
        }
        const raw = String(req.query.name ?? '')
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .replace(/[\\/]/g, ' ')
          .trim()
          .slice(0, 120);
        const id = crypto.randomUUID();
        const mime = 'application/octet-stream';
        await saveMedia({
          id,
          ownerId: req.user.id,
          kind,
          mime,
          bytes: body,
          createdAt: now(),
          name: raw || 'file',
        });
        res.status(201).json({ media: { id, url: `/api/media/${id}`, mime, name: raw || 'file', size: body.length } });
        return;
      }

      if (body.length > chatLimit) {
        return fail(res, 413, `That image is too large. Keep it under ${limitMb} MB.`);
      }
      const mime = imageMime(body);
      if (!mime) return fail(res, 415, 'Use a PNG, JPEG, WebP or GIF image.');

      const id = crypto.randomUUID();
      await saveMedia({ id, ownerId: req.user.id, kind, mime, bytes: body, createdAt: now() });
      // One live image per person per kind: drop the ones this replaces. A
      // picture or a clip in a chat is different — the older ones stay
      // readable. Bot pictures and server icons are also kept: their kind is
      // shared by every bot or server the owner has, so pruning here would
      // break another bot's picture or another server's icon. The daily media
      // prune removes the old one once nothing points at it.
      if (
        kind !== 'message' &&
        kind !== 'file' &&
        kind !== 'icon' &&
        kind !== 'server-banner' &&
        kind !== 'background' &&
        kind !== 'bot-avatar' &&
        kind !== 'bot-banner' &&
        kind !== 'emoji' &&
        kind !== 'sticker' &&
        kind !== 'sound'
      ) {
        await run('DELETE FROM media WHERE owner_id = $1 AND kind = $2 AND id <> $3', [
          req.user.id,
          kind,
          id,
        ]);
      }
      res.status(201).json({ media: { id, url: `/api/media/${id}`, mime } });
    },
  );

  // The random id is the key, like an unguessable link. A year of cache is fine
  // because a new upload gets a new id.
  router.get('/media/:id', async (req, res) => {
    if (!UUID.test(req.params.id)) return fail(res, 404, 'No such file.');
    const row = await one('SELECT mime, bytes, url, kind, owner_id, name FROM media WHERE id = $1', [
      req.params.id,
    ]);
    if (!row) return fail(res, 404, 'No such file.');
    // A picture or clip sent in a chat is private: a signed-out visitor who
    // guesses the id must not read it. Faces, banners and icons stay public so
    // an <img> on the landing page still works. An older upload may carry a
    // plain image kind by mistake; a message that points at it still makes it
    // private.
    const sent = chatMedia(row.kind)
      ? null
      : await one(
          'SELECT 1 AS ok FROM messages WHERE media_id = $1 OR $1 = ANY(media_ids) UNION ALL SELECT 1 FROM dm_messages WHERE media_id = $1 OR $1 = ANY(media_ids) LIMIT 1',
          [req.params.id],
        );
    const privateOne = chatMedia(row.kind) || Boolean(sent);
    if (privateOne) {
      const viewer = await userByToken(readToken(req));
      if (!viewer) return fail(res, 401, 'Sign in first.');
      // Being signed in is not enough: the viewer must be in the channel or the
      // conversation that holds this picture, or know someone who is.
      const channels = await all(
        'SELECT DISTINCT c.id, c.guild_id FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.media_id = $1 OR $1 = ANY(m.media_ids)',
        [req.params.id],
      );
      const dm = await one(
        `SELECT 1 AS ok FROM dm_messages m JOIN dms d ON d.id = m.dm_id
          WHERE (m.media_id = $1 OR $1 = ANY(m.media_ids))
            AND (EXISTS (SELECT 1 FROM dm_members dm WHERE dm.dm_id = d.id AND dm.user_id = $2)
                 OR d.user_a = $2 OR d.user_b = $2)
          LIMIT 1`,
        [req.params.id, viewer.id],
      );
      if (channels.length > 0) {
        // A forwarded copy gives the same file a new home. Allow any viewer
        // who can see at least one channel that holds the file, not only the
        // first row the database returns.
        let allowed = false;
        for (const channel of channels) {
          const seen = await channelAccess(channel.id, channel.guild_id, viewer.id, 'viewChannel');
          if (seen.ok) {
            allowed = true;
            break;
          }
        }
        if (!allowed) return fail(res, 403, 'Not yours to see.');
      } else if (!dm && row.owner_id !== viewer.id) {
        // Not sent in a chat and not the uploader: nobody else may look.
        return fail(res, 403, 'Not yours to see.');
      }
    }
    // A custom emoji, sticker or sound belongs to one server. A signed-out
    // visitor and a person outside that server must not read it.
    const serverAsset = SERVER_ASSET_TABLES[row.kind] ?? null;
    if (serverAsset) {
      const live = await one(`SELECT 1 AS ok FROM ${serverAsset} WHERE media_id = $1 LIMIT 1`, [
        req.params.id,
      ]);
      if (live) {
        const viewer = await userByToken(readToken(req));
        if (!viewer) return fail(res, 401, 'Sign in first.');
        const member = await one(
          `SELECT 1 AS ok FROM ${serverAsset} e
             JOIN guild_members m ON m.guild_id = e.guild_id
            WHERE e.media_id = $1 AND m.user_id = $2`,
          [req.params.id, viewer.id],
        );
        if (!member) return fail(res, 403, 'Not yours to see.');
      } else if (!sent) {
        // The server removed this sticker or sound and no chat message holds
        // its picture, so nothing may read it.
        return fail(res, 404, 'No such file.');
      }
    }
    // A chat picture and a server asset are private, so a shared cache must
    // not keep them.
    const privateMedia = privateOne || Boolean(serverAsset);
    // The checks above are done. Only now may the bytes leave the bucket.
    if (row.url) {
      // The bucket is private, so the server reads the object and passes it on.
      // Nothing is ever linked to directly.
      const wanted = String(req.headers.range ?? '');
      const object = await getObject(row.url, { range: wanted || undefined });
      if (!object.ok) {
        if (object.status === 404) return fail(res, 404, 'No such file.');
        return fail(res, 502, 'The picture store did not answer.');
      }
      res.status(object.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', row.mime);
      res.setHeader(
        'Cache-Control',
        privateMedia ? 'private, max-age=86400' : 'public, max-age=31536000, immutable',
      );
      res.setHeader('Content-Disposition', row.kind === 'file' ? attachmentHeader(row.name) : 'inline');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Accept-Ranges', 'bytes');
      if (object.contentLength) res.setHeader('Content-Length', object.contentLength);
      if (object.contentRange) res.setHeader('Content-Range', object.contentRange);
      if (!object.body) {
        res.end();
        return;
      }
      // A client that leaves early must not keep the bucket stream open.
      res.on('close', () => {
        void object.body.cancel?.().catch(() => undefined);
      });
      object.body.pipeTo(
        new WritableStream({
          write(chunk) {
            res.write(chunk);
          },
          close() {
            res.end();
          },
          abort() {
            res.end();
          },
        }),
      ).catch(() => res.end());
      return;
    }

    const bytes = row.bytes;
    if (!bytes) return fail(res, 404, 'No such file.');
    res.setHeader('Content-Type', row.mime);
    res.setHeader(
      'Cache-Control',
      privateMedia ? 'private, max-age=86400' : 'public, max-age=31536000, immutable',
    );
    res.setHeader('Content-Disposition', row.kind === 'file' ? attachmentHeader(row.name) : 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Accept-Ranges', 'bytes');

    // A video player asks for pieces of the file. Without this, seeking a clip
    // does not work and some browsers refuse to start it at all.
    const range = String(req.headers.range ?? '');
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match && bytes?.length) {
      const total = bytes.length;
      let start = match[1] ? Number(match[1]) : 0;
      let end = match[2] ? Number(match[2]) : total - 1;
      if (!match[1] && match[2]) {
        start = Math.max(0, total - Number(match[2]));
        end = total - 1;
      }
      if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < total) {
        end = Math.min(end, total - 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(end - start + 1));
        res.end(bytes.subarray(start, end + 1));
        return;
      }
      res.status(416).setHeader('Content-Range', `bytes */${total}`);
      res.end();
      return;
    }

    res.send(bytes);
  });
}
