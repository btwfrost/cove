import { all, one } from '../../db.mjs';
import { recentChannelPage, shapeChannelPage } from '../../messagePage.mjs';
import { parseAppearance, parseServerLayout } from '../../preferences.mjs';
import { bump, bumpOnce, dayKey, onceKey } from '../../metrics.mjs';

/** First-load payload for the signed-in app. */
export function registerBootstrapRoutes(router, deps) {
  const { requireAuth, fail, guildPayload, UUID } = deps;

  /** The newest page of one channel, shaped like GET /channels/:id/messages. */
  async function initialChannelPage(target, userId) {
    try {
      const rows = await recentChannelPage(target.channel.id, 50);
      const page = await shapeChannelPage(
        rows,
        { id: target.channel.id, guild_id: target.guild.id },
        userId,
        50,
        deps,
      );
      return { channelId: target.channel.id, ...page };
    } catch (error) {
      // A broken first page must not stop the rest of the app from loading.
      console.error('[bootstrap] initial channel page:', error?.message ?? error);
      return null;
    }
  }

  router.get('/bootstrap', requireAuth, async (req, res) => {
    const userId = req.user.id;
    const guildRows = await all(
      'SELECT guild_id FROM guild_members WHERE user_id = $1 ORDER BY joined_at',
      [userId],
    );
    // The server payloads and the small account reads do not need each other.
    // Start them together, so a first load waits for one round instead of one
    // round per server plus one per table.
    const [guilds, readRows, prefRows, account, savedRows, savedDmRows] = await Promise.all([
      Promise.all(guildRows.map((row) => guildPayload(row.guild_id, userId))).then((list) =>
        list.filter(Boolean),
      ),
      all('SELECT channel_id, last_read_at FROM reads WHERE user_id = $1', [userId]),
      all(
        `SELECT guild_id, channel_id, level, expires_at FROM notification_prefs
          WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > $2)`,
        [userId, Date.now()],
      ),
      one(
        `SELECT created_at, invite_shared_at, appearance, server_layout,
                (EXISTS (SELECT 1 FROM messages WHERE author_id = $1)
                 OR EXISTS (SELECT 1 FROM dm_messages WHERE author_id = $1)) AS sent
           FROM users WHERE id = $1`,
        [userId],
      ),
      all('SELECT message_id FROM saved_messages WHERE user_id = $1', [userId]),
      all('SELECT dm_message_id FROM saved_dm_messages WHERE user_id = $1', [userId]),
    ]);

    const channelIds = guilds.flatMap((guild) => guild.channels.map((channel) => channel.id));
    // Only channels this member may still see. A read marker for a channel
    // that became private must not travel to the browser.
    const visibleChannels = new Set(channelIds);
    const readState = {};
    for (const row of readRows) {
      if (visibleChannels.has(row.channel_id)) readState[row.channel_id] = row.last_read_at;
    }

    // Pick the channel whose first page travels with this response. A deep link
    // names its channel; otherwise use the channel the app opens by default.
    // DM and Friends pages send `messages=0` and skip this read.
    const requestedChannel = UUID.test(String(req.query.channel ?? ''))
      ? String(req.query.channel)
      : null;
    const wantsPage = String(req.query.messages ?? '') !== '0';
    let pageTarget = null;
    if (wantsPage) {
      let requestedKnown = false;
      if (requestedChannel) {
        for (const guild of guilds) {
          const channel = guild.channels.find((one) => one.id === requestedChannel);
          if (!channel) continue;
          requestedKnown = true;
          if (channel.type === 'text') pageTarget = { guild, channel };
          break;
        }
      }
      // A hidden or missing link falls back to the default first text channel,
      // because that is the channel the app will open instead.
      if (!pageTarget && !requestedKnown) {
        for (const guild of guilds) {
          const channel = guild.channels.find((one) => one.type === 'text');
          if (!channel) continue;
          pageTarget = { guild, channel };
          break;
        }
      }
    }

    const [metaRows, initialMessages] = await Promise.all([
      channelIds.length
        ? all(
            `SELECT channel_id, MAX(created_at) AS last FROM messages
              WHERE channel_id = ANY($1::text[]) GROUP BY channel_id`,
            [channelIds],
          )
        : Promise.resolve([]),
      pageTarget ? initialChannelPage(pageTarget, userId) : Promise.resolve(null),
    ]);
    const channelMeta = {};
    for (const row of metaRows) channelMeta[row.channel_id] = row.last;

    // The browser needs the same notice choices the server uses for a push, so
    // a muted channel is quiet in the tab too. Only current servers and channels
    // travel; a stale row cannot leak a name.
    const notificationPrefs = { guilds: {}, channels: {}, expires: {} };
    for (const row of prefRows) {
      if (!guilds.some((guild) => guild.id === row.guild_id)) continue;
      const key = row.channel_id || row.guild_id;
      if (row.channel_id) {
        if (!visibleChannels.has(row.channel_id)) continue;
        notificationPrefs.channels[row.channel_id] = row.level;
      } else {
        notificationPrefs.guilds[row.guild_id] = row.level;
      }
      if (row.expires_at != null) notificationPrefs.expires[key] = Number(row.expires_at);
    }

    const operatorName = (process.env.OPERATOR_USERNAME || 'hunter').toLowerCase();

    // One active row per person per day. The unique row is the lock, so a
    // page reload cannot count twice. A person who made the account on an
    // earlier day and comes back counts as a return.
    void bumpOnce('active', onceKey(userId, dayKey())).then((firstToday) => {
      if (firstToday && account?.created_at && dayKey(account.created_at) < dayKey()) {
        void bump('return');
      }
    });

    // The signed-in person may see their own email, but the Stripe ids stay
    // on the server. No client code reads them.
    const self = { ...req.user };
    delete self.stripeCustomerId;
    delete self.stripeSubscriptionId;
    delete self.appearance;
    delete self.server_layout;
    const visibleGuildIds = new Set(guilds.map((guild) => guild.id));

    res.json({
      user: {
        ...self,
        joinedAt: account?.created_at ?? null,
        hasSentMessage: Boolean(account?.sent),
        hasInvited: Boolean(account?.invite_shared_at),
        isOperator: req.user.username === operatorName,
      },
      guilds,
      readState,
      channelMeta,
      initialMessages,
      notificationPrefs,
      savedIds: [
        ...savedRows.map((row) => row.message_id),
        ...savedDmRows.map((row) => row.dm_message_id),
      ],
      appearance: parseAppearance(account?.appearance),
      serverLayout: parseServerLayout(account?.server_layout, { guildIds: visibleGuildIds }),
      siteOrigin: process.env.SITE_ORIGIN || null,
    });
  });
}
