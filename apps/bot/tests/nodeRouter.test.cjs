const test = require('node:test');
const assert = require('node:assert/strict');
const { NodeRouter, normalizeRegionHint, isYouTubeIpBlockError, getOverrideCap } = require('../src/music/NodeRouter');

function makeConfigs() {
  return [
    {
      name: 'au-ovh',
      label: 'Sydney (OVH Dedicated)',
      url: '10.10.0.1:2333',
      auth: 'secret',
      region: 'au',
      country: 'AU',
      location: 'Sydney, Australia',
      dataCenter: 'OVH AU',
      maxPlayers: 40,
      capacityWeight: 1.0,
    },
    {
      name: 'in-oci',
      label: 'Mumbai (Oracle Cloud)',
      url: '10.10.0.2:2333',
      auth: 'secret',
      region: 'in',
      country: 'IN',
      location: 'Mumbai, India',
      dataCenter: 'OCI ap-mumbai-1',
      maxPlayers: 15,
      capacityWeight: 0.85,
    },
    {
      name: 'na-ovh',
      label: 'Canada (OVH VPS)',
      url: '10.10.0.3:2333',
      auth: 'secret',
      region: 'na',
      country: 'CA',
      location: 'Beauharnois, Canada',
      dataCenter: 'OVH BHS',
      maxPlayers: 20,
      capacityWeight: 0.9,
    },
    {
      name: 'in-home',
      label: 'Kerala (HomeLab)',
      url: '10.10.0.4:2333',
      auth: 'secret',
      region: 'in',
      country: 'IN',
      location: 'Kerala, India',
      dataCenter: 'HomeLab',
      maxPlayers: 8,
      capacityWeight: 0.6,
      isResidential: true,
    },
  ];
}

test('normalizeRegionHint maps Discord voice regions and country codes', () => {
  assert.equal(normalizeRegionHint('india'), 'in');
  assert.equal(normalizeRegionHint('singapore'), 'in');
  assert.equal(normalizeRegionHint('sydney'), 'au');
  assert.equal(normalizeRegionHint('us-east'), 'na');
  assert.equal(normalizeRegionHint('rotterdam'), 'na');
  assert.equal(normalizeRegionHint('IN'), 'in');
  assert.equal(normalizeRegionHint('AU'), 'au');
  assert.equal(normalizeRegionHint('seas.discord.media:443/123'), 'in');
  assert.equal(normalizeRegionHint('automatic'), null);
});

test('selectNode routes Indian / seas users to in-oci over hub-local au-ovh even with higher hub RTT', () => {
  const router = new NodeRouter(makeConfigs());
  for (const name of ['au-ovh', 'in-oci', 'na-ovh', 'in-home']) {
    router.setConnected(name, true);
  }
  // Simulate hub-relative RTTs from Sydney (au-ovh=5ms, in-oci=320ms, na-ovh=420ms, in-home=580ms)
  router.states.get('au-ovh').agentRttMs = 5;
  router.states.get('in-oci').agentRttMs = 320;
  router.states.get('na-ovh').agentRttMs = 420;
  router.states.get('in-home').agentRttMs = 580;

  assert.equal(router.selectNode({ guildId: 'g-in-web', regionHint: 'IN' }), 'in-oci');
  assert.equal(router.selectNode({ guildId: 'g-seas', regionHint: 'seas.discord.media:443/1439599116668768321' }), 'in-oci');
  assert.equal(router.selectNode({ guildId: 'g-au', regionHint: 'AU' }), 'au-ovh');
  assert.equal(router.selectNode({ guildId: 'g-us', regionHint: 'US' }), 'na-ovh');
});

test('selectNode prefers closest region when nodes are equally healthy', () => {
  const router = new NodeRouter(makeConfigs());
  for (const name of ['au-ovh', 'in-oci', 'na-ovh', 'in-home']) {
    router.setConnected(name, true);
  }

  assert.equal(router.selectNode({ guildId: 'g-in', regionHint: 'india' }), 'in-oci');
  assert.equal(router.selectNode({ guildId: 'g-au', regionHint: 'sydney' }), 'au-ovh');
  assert.equal(router.selectNode({ guildId: 'g-na', regionHint: 'us-east' }), 'na-ovh');
});

test('selectNode skips YouTube-blocked datacenter node and fails over to residential', () => {
  const router = new NodeRouter(makeConfigs());
  for (const name of ['au-ovh', 'in-oci', 'na-ovh', 'in-home']) {
    router.setConnected(name, true);
  }
  router.markYouTubeBlocked('in-oci', 60_000);
  router.markYouTubeBlocked('au-ovh', 60_000);
  router.markYouTubeBlocked('na-ovh', 60_000);

  const picked = router.selectNode({ guildId: 'g1', regionHint: 'india', isYouTube: true });
  assert.equal(picked, 'in-home');
});

test('selectNode sticks to assigned healthy node and fails over on disconnect', () => {
  const router = new NodeRouter(makeConfigs());
  for (const name of ['au-ovh', 'in-oci', 'na-ovh', 'in-home']) {
    router.setConnected(name, true);
  }
  const first = router.selectNode({ guildId: 'g-sticky', regionHint: 'india' });
  assert.equal(first, 'in-oci');

  // Even if region hint changes, sticky session holds while healthy
  assert.equal(router.selectNode({ guildId: 'g-sticky', regionHint: 'sydney' }), 'in-oci');

  // Disconnect pinned node -> routes seamlessly to next best healthy node
  router.setConnected('in-oci', false);
  const failover = router.selectNode({ guildId: 'g-sticky', regionHint: 'sydney' });
  assert.equal(failover, 'au-ovh');
});

test('getSnapshot exposes live node metrics and frame deficit ratio', () => {
  const router = new NodeRouter(makeConfigs());
  router.setConnected('au-ovh', true);
  router.updateLavalinkStats('au-ovh', {
    players: 3,
    playingPlayers: 2,
    frameStats: { sent: 1000, deficit: 10, nulled: 5 },
  });
  router.recordDeliveryLatency('au-ovh', 420);

  const snap = router.getSnapshot();
  const au = snap.find((n) => n.name === 'au-ovh');
  assert.ok(au);
  assert.equal(au.active_players, 2);
  assert.equal(au.delivery_ms, 420);
  assert.equal(au.frame_deficit_ratio, 0.015);
  assert.equal(au.connected, true);
});

test('isYouTubeIpBlockError ignores unavailable videos and matches real bot/rate blocks', () => {
  assert.equal(
    isYouTubeIpBlockError(
      'All clients failed to load the item.',
      'Client [ANDROID_VR] failed: This video is not available\nClient [WEB] failed: Video unavailable'
    ),
    false
  );
  assert.equal(
    isYouTubeIpBlockError('All clients failed', 'Client [WEB] failed: Sign in to confirm you are not a bot'),
    true
  );
  assert.equal(isYouTubeIpBlockError('HTTP 429 Too Many Requests'), true);
});

test('clearYouTubeBlocked restores a node once playback succeeds', () => {
  const router = new NodeRouter(makeConfigs());
  router.markYouTubeBlocked('au-ovh', 60_000);
  assert.equal(router.isNodeYouTubeBlocked('au-ovh'), true);
  router.clearYouTubeBlocked('au-ovh');
  assert.equal(router.isNodeYouTubeBlocked('au-ovh'), false);
});

test('selectNode prioritizes residential node for YouTube once a datacenter node is blocked and disconnected score is 0', () => {
  const router = new NodeRouter(makeConfigs());
  for (const name of ['au-ovh', 'in-oci', 'na-ovh', 'in-home']) {
    router.setConnected(name, true);
  }
  router.markYouTubeBlocked('in-oci', 60_000);
  assert.equal(router.selectNode({ guildId: 'g-yt', regionHint: 'sydney', isYouTube: true }), 'in-home');

  router.setConnected('na-ovh', false);
  const na = router.getSnapshot().find((n) => n.name === 'na-ovh');
  assert.equal(na.score, 0);
});

test('guarded node override honors healthy pin and bypasses stressed/full nodes', () => {
  const router = new NodeRouter(makeConfigs());
  for (const name of ['au-ovh', 'in-oci', 'na-ovh', 'in-home']) {
    router.setConnected(name, true);
  }
  assert.equal(getOverrideCap(15), 12);
  assert.equal(getOverrideCap(40), 32);

  // Pin India guild to na-ovh while healthy -> honors override
  router.setGuildOverride('g-ov', 'na-ovh');
  assert.equal(router.selectNode({ guildId: 'g-ov', regionHint: 'IN' }), 'na-ovh');

  // Push na-ovh to CPU >= 75% -> bypasses override and routes dynamically to in-oci
  router.states.get('na-ovh').metrics = {
    node_id: 'na-ovh',
    architecture: 'x86_64',
    cpu_cores: 4,
    cpu_percent: 78,
    load_1m: 3.1,
    ram_total_mb: 8000,
    ram_avail_mb: 4000,
    disk_total_gb: 60,
    disk_avail_gb: 40,
    uptime_s: 1000,
    timestamp: Date.now() / 1000,
  };
  assert.equal(router.selectNode({ guildId: 'g-ov', regionHint: 'IN' }), 'in-oci');

  // Cool CPU back down, push active players to 80% cap (16/20) -> still bypassed
  router.states.get('na-ovh').metrics.cpu_percent = 20;
  router.states.get('na-ovh').stats.playingPlayers = 16;
  assert.equal(router.selectNode({ guildId: 'g-ov', regionHint: 'IN' }), 'in-oci');

  // Low RAM (< 1024 MB) -> bypassed
  router.states.get('na-ovh').stats.playingPlayers = 0;
  router.states.get('na-ovh').metrics.ram_avail_mb = 900;
  assert.equal(router.selectNode({ guildId: 'g-ov', regionHint: 'IN' }), 'in-oci');

  // Frame degradation (> 5% with >= 50 frames) -> bypassed
  router.states.get('na-ovh').metrics.ram_avail_mb = 4000;
  router.states.get('na-ovh').stats = { players: 1, playingPlayers: 1, frameSent: 100, frameDeficit: 10, frameNulled: 0 };
  assert.equal(router.selectNode({ guildId: 'g-ov', regionHint: 'IN' }), 'in-oci');

  // Clear override -> standard dynamic routing
  router.setGuildOverride('g-ov', null);
  assert.equal(router.getGuildOverride('g-ov'), undefined);
});
