const assert = require('node:assert/strict');
const test = require('node:test');
const { Client, PermissionFlagsBits, PermissionsBitField } = require('discord.js');
const { MusicManager } = require('../src/music/MusicManager');
const { QueueManager } = require('../src/music/QueueManager');
const {
  hasPlaybackControlPermission,
  voiceControlError,
  resolveServerPlaylistRole,
  PLAYBACK_MOD_PERMISSION_MESSAGE,
} = require('../src/utils/voiceGuard');
const { playbackControlRows, nowPlayingEmbed } = require('../src/utils/embeds');
const {
  formatTrackActivityLabel,
  formatGlobalPresenceText,
  formatVoiceChannelStatus,
  IDLE_VOICE_CHANNEL_STATUS,
  formatApplicationDescription,
  syncApplicationDescription,
  PresenceSyncService,
} = require('../src/utils/presenceSync');
const { resolveActiveGuildId } = require('../src/utils/activeGuild');

function makeInteraction({ channelId = 'vc-1', activeChannelId = 'vc-1', perms = 0n, channelPerms = null } = {}) {
  const guildId = 'guild-1';
  const connections = new Map();
  if (activeChannelId) connections.set(guildId, { channelId: activeChannelId });
  const musicManager = { shoukaku: { connections } };
  const member = {
    id: 'user-1',
    permissions: new PermissionsBitField(perms),
    voice: {
      channelId,
      channel: channelId
        ? {
            id: channelId,
            permissionsFor: () => (channelPerms !== null ? new PermissionsBitField(channelPerms) : new PermissionsBitField(0n)),
          }
        : null,
    },
  };
  return {
    interaction: { guildId, member, user: { id: 'user-1' } },
    musicManager,
  };
}

test('playback control permissions allow Drag/Disconnect, Server Mute, Server Deafen, Kick, or Admin', () => {
  const allowedBits = [
    PermissionFlagsBits.MoveMembers,
    PermissionFlagsBits.MuteMembers,
    PermissionFlagsBits.DeafenMembers,
    PermissionFlagsBits.KickMembers,
    PermissionFlagsBits.Administrator,
  ];

  for (const bit of allowedBits) {
    const { interaction, musicManager } = makeInteraction({ perms: bit });
    assert.equal(voiceControlError(interaction, musicManager, { requireModPermission: true }), null);
  }

  // Channel-level voice permission override (MoveMembers on that VC) also grants control.
  const channelOverride = makeInteraction({ perms: 0n, channelPerms: PermissionFlagsBits.MoveMembers });
  assert.equal(voiceControlError(channelOverride.interaction, channelOverride.musicManager, { requireModPermission: true }), null);
  assert.equal(
    hasPlaybackControlPermission(
      channelOverride.interaction.member,
      channelOverride.interaction.member.voice.channel
    ),
    true
  );
});

test('regular listeners without voice mod or kick permissions are blocked from pause/play buttons', () => {
  const listenerPerms = PermissionFlagsBits.Connect | PermissionFlagsBits.Speak | PermissionFlagsBits.SendMessages;
  const { interaction, musicManager } = makeInteraction({ perms: listenerPerms });

  assert.equal(
    voiceControlError(interaction, musicManager, { requireModPermission: true }),
    PLAYBACK_MOD_PERMISSION_MESSAGE
  );
  // Queuing (/play) still works for listeners in the same voice channel.
  assert.equal(voiceControlError(interaction, musicManager, { requireModPermission: false }), null);
});

test('voiceControlError rejects users outside the bot voice channel', () => {
  const { interaction, musicManager } = makeInteraction({
    channelId: 'vc-other',
    activeChannelId: 'vc-1',
    perms: PermissionFlagsBits.Administrator,
  });
  assert.match(
    voiceControlError(interaction, musicManager, { requireModPermission: true }),
    /same voice channel/
  );
});

test('playbackControlRows renders Pause/Resume toggle and QueueManager removes duplicates cleanly', async () => {
  const playingRows = playbackControlRows({
    isPaused: false,
    loopMode: 'off',
    currentTrack: { title: 'Track', author: 'Artist', url: 'https://example.com', identifier: '1', duration: 1000, source: 'youtube', requestedBy: 'User' },
  });
  assert.equal(playingRows.length, 2);
  assert.equal(playingRows[0].components[1].data.custom_id, 'beehive:toggle');
  assert.equal(playingRows[0].components[1].data.label, 'Pause');

  const pausedRows = playbackControlRows({
    isPaused: true,
    loopMode: 'track',
    currentTrack: { title: 'Track', author: 'Artist', url: 'https://example.com', identifier: '1', duration: 1000, source: 'youtube', requestedBy: 'User' },
  });
  assert.equal(pausedRows[0].components[1].data.label, 'Resume');

  const sampleQueue = Array.from({ length: 7 }, (_, i) => ({
    title: `Song ${i + 1}`,
    author: `Artist ${i + 1}`,
    url: `https://www.youtube.com/watch?v=id00000000${i}`,
    identifier: `id00000000${i}`,
    source: 'youtube',
    duration: 180000,
    requestedBy: 'User',
  }));
  const embed = nowPlayingEmbed(
    {
      title: 'Main Song',
      author: 'Main Artist',
      url: 'https://www.youtube.com/watch?v=abc12345678',
      identifier: 'abc12345678',
      artworkUrl: 'https://img.youtube.com/vi/abc12345678/mqdefault.jpg',
      source: 'youtube',
      duration: 240000,
      requestedBy: 'Aromal',
    },
    60000,
    { isPaused: false, loopMode: 'off', volume: 80, queue: sampleQueue }
  ).toJSON();
  assert.equal(embed.image.url, 'https://img.youtube.com/vi/abc12345678/hqdefault.jpg');
  const upNextField = embed.fields.find((f) => f.name === 'Up Next');
  assert.ok(upNextField);
  assert.ok(upNextField.value.includes('Song 1'));
  assert.ok(upNextField.value.includes('Song 5'));
  assert.equal(upNextField.value.includes('Song 6'), false);
  assert.ok(upNextField.value.includes('+2 more in queue'));

  const queue = new QueueManager();
  queue.addMany([
    { title: 'A', author: 'X', url: 'u1', identifier: 'id1', source: 'youtube', duration: 1000, requestedBy: 'U' },
    { title: 'A', author: 'X', url: 'u1', identifier: 'id1', source: 'youtube', duration: 1000, requestedBy: 'U' },
    { title: 'B', author: 'Y', url: 'u2', identifier: 'id2', source: 'youtube', duration: 1000, requestedBy: 'U' },
  ]);
  assert.equal(queue.removeDuplicates(), 1);
  assert.equal(queue.length, 2);

  const redis = { async set() {}, async publish() {}, async del() {} };
  const music = new MusicManager(new Client({ intents: [] }), redis);
  await music.setAutoplay('guild-1', true);
  assert.equal(music.getState('guild-1').autoplay, true);
});

test('presence formatting clears global presence when idle and formats 1/multi-guild playback', () => {
  assert.equal(formatGlobalPresenceText([]), null);
  assert.equal(
    formatTrackActivityLabel({ title: 'Faded', author: 'Alan Walker' }),
    'Faded — Alan Walker'
  );
  // Avoids duplicating author when title already includes it.
  assert.equal(
    formatTrackActivityLabel({ title: 'Alan Walker - Faded', author: 'Alan Walker' }),
    'Alan Walker - Faded'
  );

  const stateA = {
    guildId: 'g1',
    isPlaying: true,
    isPaused: false,
    currentTrack: { title: 'Song A', author: 'Artist A' },
  };
  const stateB = {
    guildId: 'g2',
    isPlaying: true,
    isPaused: false,
    currentTrack: { title: 'Song B', author: 'Artist B' },
  };
  const pausedState = {
    guildId: 'g3',
    isPlaying: false,
    isPaused: true,
    currentTrack: { title: 'Song C', author: 'Artist C' },
  };

  assert.equal(formatGlobalPresenceText([stateA]), 'Song A — Artist A');
  assert.equal(formatGlobalPresenceText([stateA, stateB]), 'music in 2 servers');
  assert.equal(formatGlobalPresenceText([pausedState, stateB]), 'Song B — Artist B');
  assert.equal(formatGlobalPresenceText([pausedState]), 'Paused: Song C — Artist C');

  assert.equal(formatVoiceChannelStatus(stateA), 'Song A — Artist A');
  assert.equal(formatVoiceChannelStatus(pausedState), 'Paused: Song C — Artist C');
  assert.equal(formatVoiceChannelStatus({ ...stateA, currentTrack: null }), IDLE_VOICE_CHANNEL_STATUS);
  assert.equal(formatVoiceChannelStatus({ ...stateA, currentTrack: null }, false), '');
});

test('PresenceSyncService updates per-guild voice status, clears on stop/move, and handles 403 softly', async () => {
  const activities = [];
  const restCalls = [];
  const fakeClient = {
    user: {
      setActivity: (name, options) => activities.push({ name, type: options?.type }),
      setPresence: (data) => activities.push({ cleared: true, activities: data.activities }),
    },
    guilds: { cache: new Map() },
    rest: {
      put: async (route, opts) => {
        restCalls.push({ route, body: opts.body });
        if (route === '/channels/vc-403/voice-status') {
          throw new Error('Missing Permissions');
        }
      },
    },
  };

  const queues = new Map();
  const connections = new Map();
  const states = new Map();
  const fakeMusic = {
    queues,
    shoukaku: { connections },
    getState: (gid) => states.get(gid) ?? { guildId: gid, isPlaying: false, isPaused: false, currentTrack: null },
  };

  const sync = new PresenceSyncService(fakeClient, fakeMusic);

  // Initial idle sync clears activity rather than setting a website fallback
  sync.syncGlobalPresence();
  assert.deepEqual(activities.at(-1), { cleared: true, activities: [] });

  // Start playing in guild-1 on vc-1
  connections.set('g1', { channelId: 'vc-1' });
  const s1 = { guildId: 'g1', isPlaying: true, isPaused: false, currentTrack: { title: 'Track One', author: 'Artist One' } };
  queues.set('g1', {});
  states.set('g1', s1);
  await sync.syncGuild('g1', s1);

  assert.equal(activities.at(-1).name, 'Track One — Artist One');
  assert.deepEqual(restCalls.at(-1), { route: '/channels/vc-1/voice-status', body: { status: 'Track One — Artist One' } });

  // Deduplicates identical repeated calls
  const prevCount = restCalls.length;
  await sync.syncGuild('g1', s1);
  assert.equal(restCalls.length, prevCount);

  // Moving to vc-2 clears vc-1 and sets vc-2
  connections.set('g1', { channelId: 'vc-2' });
  await sync.syncGuild('g1', s1);
  assert.deepEqual(restCalls.slice(-2), [
    { route: '/channels/vc-1/voice-status', body: { status: '' } },
    { route: '/channels/vc-2/voice-status', body: { status: 'Track One — Artist One' } },
  ]);

  // Stopping in g1 while still connected to vc-2 sets idle VC status and clears global presence
  const sIdle = { guildId: 'g1', isPlaying: false, isPaused: false, currentTrack: null };
  states.set('g1', sIdle);
  await sync.syncGuild('g1', sIdle);
  assert.deepEqual(activities.at(-1), { cleared: true, activities: [] });
  assert.deepEqual(restCalls.at(-1), { route: '/channels/vc-2/voice-status', body: { status: IDLE_VOICE_CHANNEL_STATUS } });

  // Disconnecting g1 from vc-2 clears the voice channel status completely
  connections.delete('g1');
  await sync.syncGuild('g1', sIdle);
  assert.deepEqual(restCalls.at(-1), { route: '/channels/vc-2/voice-status', body: { status: '' } });

  // 403 permission rejection on vc-403 never throws
  connections.set('g2', { channelId: 'vc-403' });
  const s403 = { guildId: 'g2', isPlaying: true, isPaused: false, currentTrack: { title: 'Forbidden VC', author: '' } };
  queues.set('g2', {});
  states.set('g2', s403);
  await sync.syncGuild('g2', s403);
});

test('resolveActiveGuildId prioritizes user+bot same VC, then user VC, then bot active, within allowed guilds', () => {
  const guildMap = new Map([
    [
      'g1',
      {
        voiceStates: { cache: new Map() },
        members: { cache: new Map(), me: { voice: { channelId: 'vc-bot-1' } } },
      },
    ],
    [
      'g2',
      {
        voiceStates: { cache: new Map([['user-1', { channelId: 'vc-user-2' }]]) },
        members: { cache: new Map(), me: { voice: { channelId: null } } },
      },
    ],
    [
      'g3',
      {
        voiceStates: { cache: new Map([['user-1', { channelId: 'vc-3' }]]) },
        members: { cache: new Map(), me: { voice: { channelId: 'vc-3' } } },
      },
    ],
  ]);

  const connections = new Map([
    ['g1', { channelId: 'vc-bot-1' }],
    ['g3', { channelId: 'vc-3' }],
  ]);
  const states = new Map([
    ['g1', { isPlaying: true, currentTrack: { title: 'A' } }],
    ['g2', { isPlaying: false, currentTrack: null }],
    ['g3', { isPlaying: true, currentTrack: { title: 'C' } }],
  ]);

  const fakeClient = { guilds: { cache: guildMap } };
  const fakeMusic = {
    shoukaku: { connections },
    getState: (gid) => states.get(gid) ?? { isPlaying: false, currentTrack: null },
  };

  // Both user and bot in vc-3 wins over g1 (bot playing alone) and g2 (user alone)
  assert.deepEqual(resolveActiveGuildId(fakeClient, fakeMusic, 'user-1', ['g1', 'g2', 'g3']), {
    discord_guild_id: 'g3',
    reason: 'user_and_bot_vc',
  });

  // When g3 is excluded from user's allowed list, user's own VC in g2 beats bot-only playing in g1
  assert.deepEqual(resolveActiveGuildId(fakeClient, fakeMusic, 'user-1', ['g1', 'g2']), {
    discord_guild_id: 'g2',
    reason: 'user_vc',
  });

  // When user is not in any VC, falls back to active bot playback in g1
  assert.deepEqual(resolveActiveGuildId(fakeClient, fakeMusic, 'user-other', ['g1', 'g2']), {
    discord_guild_id: 'g1',
    reason: 'bot_active',
  });

  // Idle when nothing matches
  assert.deepEqual(resolveActiveGuildId(fakeClient, fakeMusic, 'user-other', ['g2']), {
    discord_guild_id: null,
    reason: null,
  });
});

test('syncApplicationDescription formats short bio with full web URL and updates only when changed', async () => {
  const description = formatApplicationDescription('https://beehive.kiducode.com/');
  assert.ok(description.length <= 100);
  assert.equal(description, 'Discord music bot with live web player.\nhttps://beehive.kiducode.com');

  const edits = [];
  const staleClient = {
    application: {
      fetch: async () => ({
        description: 'old text',
        edit: async (opts) => {
          edits.push(opts);
        },
      }),
    },
  };
  assert.equal(await syncApplicationDescription(staleClient, 'https://beehive.kiducode.com'), true);
  assert.deepEqual(edits, [{ description }]);

  const upToDateClient = {
    application: {
      fetch: async () => ({
        description,
        edit: async (opts) => {
          edits.push(opts);
        },
      }),
    },
  };
  assert.equal(await syncApplicationDescription(upToDateClient, 'https://beehive.kiducode.com'), false);
  assert.equal(edits.length, 1);
});

test('resolveServerPlaylistRole grants dj to Move+Deafen+Mute voice mods without granting admin', async () => {
  const voiceModPerms =
    PermissionFlagsBits.MoveMembers |
    PermissionFlagsBits.DeafenMembers |
    PermissionFlagsBits.MuteMembers;
  const partialPerms = PermissionFlagsBits.MoveMembers | PermissionFlagsBits.MuteMembers;

  const guild = {
    ownerId: 'owner-1',
    members: {
      cache: new Map([
        ['admin-user', { permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild) }],
        ['voice-mod', { permissions: new PermissionsBitField(voiceModPerms) }],
        ['stale-viewer', { permissions: new PermissionsBitField(0n) }],
        ['partial-mod', { permissions: new PermissionsBitField(partialPerms) }],
      ]),
      fetch: async (target) => {
        const id = typeof target === 'string' ? target : target?.user;
        if (id === 'fetched-mod' || id === 'stale-viewer') {
          return { permissions: new PermissionsBitField(voiceModPerms) };
        }
        return null;
      },
    },
  };

  assert.equal(await resolveServerPlaylistRole(guild, 'owner-1'), 'admin');
  assert.equal(await resolveServerPlaylistRole(guild, 'admin-user'), 'admin');
  assert.equal(await resolveServerPlaylistRole(guild, 'voice-mod'), 'dj');
  assert.equal(await resolveServerPlaylistRole(guild, 'fetched-mod'), 'dj');
  assert.equal(await resolveServerPlaylistRole(guild, 'stale-viewer'), 'dj');
  assert.equal(await resolveServerPlaylistRole(guild, 'partial-mod'), 'viewer');
  assert.equal(await resolveServerPlaylistRole(guild, 'unknown-user'), 'viewer');
});

test('single active session rule blocks non-admins on a second server while exempting admins', () => {
  const guildA = '111111111111111111';
  const guildB = '222222222222222222';
  const qA = new QueueManager();
  qA.current = {
    title: 'Song A',
    author: 'Artist A',
    url: 'https://example.com/a',
    identifier: 'a',
    duration: 180000,
    source: 'youtube',
    requestedBy: 'User One',
    requestedById: 'user-normal',
  };

  const fakeManager = {
    client: {
      guilds: {
        cache: new Map([
          [guildA, { name: 'Server One' }],
          [guildB, { name: 'Server Two' }],
        ]),
      },
    },
    shoukaku: {
      connections: new Map([[guildA, { state: 1, channelId: 'vc-1' }]]),
      players: new Map([[guildA, { track: 'encoded-track' }]]),
    },
    queues: new Map([[guildA, qA]]),
    sessionOwners: new Map([[guildA, 'user-normal']]),
    isAdminDiscordUser: MusicManager.prototype.isAdminDiscordUser,
    isGuildVoiceConnected: MusicManager.prototype.isGuildVoiceConnected,
    isGuildSessionActive: MusicManager.prototype.isGuildSessionActive,
    claimSessionOwner: MusicManager.prototype.claimSessionOwner,
    getActiveSessionConflictError: MusicManager.prototype.getActiveSessionConflictError,
  };

  // Same server is allowed
  assert.equal(fakeManager.getActiveSessionConflictError(guildA, 'user-normal', false), null);
  // Different server is blocked for normal user
  assert.match(
    fakeManager.getActiveSessionConflictError(guildB, 'user-normal', false),
    /already have an active music session in Server One/
  );
  // Different user is allowed on Server Two
  assert.equal(fakeManager.getActiveSessionConflictError(guildB, 'user-other', false), null);
  // Admin user is exempt even when owning Server One
  assert.equal(fakeManager.getActiveSessionConflictError(guildB, 'user-normal', true), null);

  // Once Server One session stops and disconnects, normal user can start Server Two
  qA.reset();
  fakeManager.shoukaku.connections.delete(guildA);
  fakeManager.shoukaku.players.delete(guildA);
  assert.equal(fakeManager.getActiveSessionConflictError(guildB, 'user-normal', false), null);
  assert.equal(fakeManager.sessionOwners.has(guildA), false);
});

test('getHumanListenerCount counts only non-bot voice members and standby advances live state', () => {
  const guildId = '111111111111111111';
  const vcId = 'vc-24x7';
  const membersEmpty = new Map([['bot-1', { user: { bot: true } }]]);
  const membersWithHuman = new Map([
    ['bot-1', { user: { bot: true } }],
    ['user-1', { user: { bot: false } }],
  ]);

  const channel = { id: vcId, members: membersEmpty };
  const fakeManager = {
    client: {
      user: { id: 'bot-1' },
      guilds: {
        cache: new Map([
          [guildId, { channels: { cache: new Map([[vcId, channel]]) }, voiceStates: { cache: new Map() } }],
        ]),
      },
    },
    shoukaku: {
      connections: new Map([[guildId, { state: 1, channelId: vcId }]]),
      players: new Map(),
    },
    queues: new Map(),
    bufferingProgress: new Map(),
    emptyChannelStandby: new Map([
      [guildId, { trackStartedAt: Date.now() - 12000, trackStartPositionMs: 30000, timer: null }],
    ]),
    nodeRouter: { getAssignedNode: () => null, getNodeState: () => null },
    getQueue(id) {
      if (!this.queues.has(id)) this.queues.set(id, new QueueManager());
      return this.queues.get(id);
    },
    getDiscordBotVoiceChannelId: MusicManager.prototype.getDiscordBotVoiceChannelId,
    getHumanListenerCount: MusicManager.prototype.getHumanListenerCount,
    getStandbyPositionMs: MusicManager.prototype.getStandbyPositionMs,
    getState: MusicManager.prototype.getState,
  };

  assert.equal(fakeManager.getHumanListenerCount(guildId), 0);
  channel.members = membersWithHuman;
  assert.equal(fakeManager.getHumanListenerCount(guildId), 1);

  const q = fakeManager.getQueue(guildId);
  q.current = {
    title: 'Radio Track',
    author: 'Artist',
    url: 'https://example.com/radio',
    identifier: 'r1',
    duration: 180000,
    source: 'youtube',
    requestedBy: 'User',
  };
  const state = fakeManager.getState(guildId);
  assert.equal(state.isPlaying, true);
  assert.equal(state.isPaused, false);
  assert.ok(state.positionMs >= 41500 && state.positionMs <= 45000);
});
