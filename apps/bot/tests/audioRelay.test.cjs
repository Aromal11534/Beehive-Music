const test = require('node:test');
const assert = require('node:assert/strict');
const { extractYouTubeVideoId, relayKeyForVideoId, AudioRelayService } = require('../src/services/AudioRelayService');

test('extractYouTubeVideoId extracts 11-char IDs from identifiers and URLs', () => {
  assert.equal(extractYouTubeVideoId({ source: 'youtube', identifier: 'fTIWs6On5sw', url: '' }), 'fTIWs6On5sw');
  assert.equal(extractYouTubeVideoId({ source: 'youtube', identifier: '', url: 'https://www.youtube.com/watch?v=eTCyzvrQj4U' }), 'eTCyzvrQj4U');
  assert.equal(extractYouTubeVideoId({ source: 'spotify', identifier: 'abc', url: 'https://youtu.be/dQw4w9WgXcQ' }), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeVideoId({ source: 'soundcloud', identifier: '123456', url: 'https://soundcloud.com/a/b' }), null);
});

test('relayKeyForVideoId returns deterministic 32-char lowercase hex key', () => {
  const k1 = relayKeyForVideoId('fTIWs6On5sw');
  const k2 = relayKeyForVideoId('fTIWs6On5sw');
  assert.equal(k1, k2);
  assert.match(k1, /^[a-f0-9]{32}$/);
  assert.notEqual(k1, relayKeyForVideoId('eTCyzvrQj4U'));
});

test('AudioRelayService fetches from residential relay and uploads to VPS cache node', async () => {
  const calls = [];
  const origFetch = global.fetch;
  const fakeBytes = Buffer.from('FAKE_OPUS_AUDIO_BYTES');
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', token: init.headers?.['X-Node-Token'] });
    if (String(url).includes('10.10.0.1:9100/cache/') && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ exists: false }), { status: 200 });
    }
    if (String(url).includes('10.10.0.4:9100/fetch?id=fTIWs6On5sw')) {
      return new Response(fakeBytes, {
        status: 200,
        headers: { 'X-Audio-Ext': 'webm', 'Content-Length': String(fakeBytes.length) },
      });
    }
    if (String(url).includes('10.10.0.1:9100/cache/') && init.method === 'PUT') {
      const key = relayKeyForVideoId('fTIWs6On5sw');
      return new Response(JSON.stringify({ ok: true, path: `/cache/audio/${key}.webm`, size: fakeBytes.length }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const relay = new AudioRelayService(
      [
        {
          name: 'au-ovh',
          label: 'Sydney',
          url: '10.10.0.1:2333',
          auth: 'pw',
          agentUrl: 'http://10.10.0.1:9100/metrics',
          region: 'au',
          country: 'AU',
          location: 'Sydney',
          dataCenter: 'OVH',
          maxPlayers: 40,
          capacityWeight: 1,
        },
        {
          name: 'in-home',
          label: 'Kerala',
          url: '10.10.0.4:2333',
          auth: 'pw',
          agentUrl: 'http://10.10.0.4:9100/metrics',
          region: 'in',
          country: 'IN',
          location: 'Kerala',
          dataCenter: 'HomeLab',
          maxPlayers: 8,
          capacityWeight: 0.6,
          isResidential: true,
        },
      ],
      'secret-tok'
    );

    const out = await relay.ensureCachedOnNode('au-ovh', 'fTIWs6On5sw');
    assert.equal(out, `/cache/audio/${relayKeyForVideoId('fTIWs6On5sw')}.webm`);
    assert.equal(calls.length, 3);
    assert.ok(calls.every((c) => c.token === 'secret-tok'));
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[2].method, 'PUT');
  } finally {
    global.fetch = origFetch;
  }
});
