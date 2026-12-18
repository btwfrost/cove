// Short-lived SFU join tokens. Mesh voice stays the default; these tokens
// let an SFU client (LiveKit-compatible) join room `channel:<id>`.
import { one } from '../db.mjs';
import { channelAccess } from '../perms.mjs';
import { needsScreening } from '../screening.mjs';
import { MAX_STAGE_SPEAKERS, roomSnapshotAll } from '../rooms.mjs';
import { mintSfuToken, sfuConfig, sfuPublishPolicy } from '../sfu.mjs';

export function addSfuRoutes(router, deps) {
  const { requireAuth, fail, rateLimit } = deps;

  router.post('/channels/:channelId/voice/sfu-token', requireAuth, async (req, res) => {
    if (!rateLimit(`sfu-token:${req.user.id}`, 60, 60_000)) {
      return fail(res, 429, 'Slow down a moment.');
    }
    const config = sfuConfig();
    if (!config.enabled) {
      return fail(res, 503, 'SFU voice is not configured on this server.');
    }
    const channel = await one('SELECT * FROM channels WHERE id = $1', [req.params.channelId]);
    if (!channel || (channel.type !== 'voice' && channel.type !== 'stage')) {
      return fail(res, 404, 'Voice channel not found.');
    }
    const seen = await channelAccess(channel.id, channel.guild_id, req.user.id, 'viewChannel');
    if (!seen.ok) return fail(res, 404, 'Voice channel not found.');
    if (await needsScreening(channel.guild_id, req.user.id)) {
      return fail(res, 403, 'Accept the server rules before joining voice.');
    }
    if ((await deps.memberTimeout(channel.guild_id, req.user.id)) > deps.now()) {
      return fail(res, 403, 'You are timed out in this server.');
    }

    const seats =
      channel.type === 'stage'
        ? (await roomSnapshotAll().catch(() => [])).filter(
            (entry) => entry.channelId === channel.id,
          )
        : [];
    const canPublish = sfuPublishPolicy({
      channelType: channel.type,
      seats,
      userId: req.user.id,
      maxSpeakers: MAX_STAGE_SPEAKERS,
    });
    const room = `channel:${channel.id}`;
    const displayName = req.user.displayName || req.user.username || req.user.id;
    const minted = mintSfuToken({
      userId: req.user.id,
      displayName,
      room,
      canPublish,
      metadata: {
        guildId: channel.guild_id,
        channelId: channel.id,
        role: channel.type === 'stage' ? (canPublish ? 'speaker' : 'listener') : 'speaker',
        displayName,
      },
      config,
    });
    if (!minted) return fail(res, 503, 'SFU voice is not configured on this server.');
    res.json({ enabled: true, ...minted });
  });
}
