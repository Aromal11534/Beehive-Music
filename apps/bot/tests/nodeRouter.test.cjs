const test = require('node:test');
const assert = require('node:assert/strict');
const { NodeRouter, normalizeRegionHint } = require('../src/music/NodeRouter');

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
  assert.equal(normalizeRegionHint('automatic'), null);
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
