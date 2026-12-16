const assert = require('node:assert/strict');
const test = require('node:test');
const { Client } = require('discord.js');
const { MusicManager } = require('../src/music/MusicManager');
const { QueueManager } = require('../src/music/QueueManager');

function track(title) {
  return { title, author: 'Artist', url: '', identifier: title, source: 'unknown', duration: 1000, requestedBy: 'Listener' };
}

function musicManager() {
  const redis = { async set() {}, async publish() {}, async del() {} };
  return new MusicManager(new Client({ intents: [] }), redis);
}

test('rejecting an oversized replacement preserves the current track and queue', async () => {
  const music = musicManager();
  const queue = music.getQueue('guild');
  queue.current = track('Playing');
  queue.add(track('Queued'));
  const before = [...queue.tracks];

  await assert.rejects(
    music.playWebTracks('guild', ['First', 'Second', 'Third'].map(track), 'play', 1),
    /Queue limit/
  );
  assert.equal(queue.current.title, 'Playing');
  assert.deepEqual(queue.tracks, before);
});

test('an overlong resolved track leaves an idle player ready for the next request', async () => {
  const music = musicManager();
  const node = {
    name: 'local', state: 1,
    rest: { async resolve() {
      return { loadType: 'track', data: { encoded: 'resolved', info: { length: 6000, isStream: false } } };
    } },
  };
  music.shoukaku.nodes.set(node.name, node);
  music.shoukaku.players.set('guild', { node, async stopTrack() {} });

  await assert.rejects(
    music.playWebTracks('guild', [{ ...track('Long'), maxDurationMs: 5000 }], 'play'),
    /5 second duration limit/
  );
  assert.equal(music.getState('guild').currentTrack, null);
});

test('queue repeat preserves every track beyond the history limit', () => {
  const queue = new QueueManager();
  const titles = Array.from({ length: 125 }, (_, i) => String(i));
  queue.addMany(titles.map(track));
  queue.loopMode = 'queue';
  for (let cycle = 0; cycle < 2; cycle++) {
    assert.deepEqual(titles.map(() => queue.next().title), titles);
  }
  assert.equal(queue.history.length, 100);
});

test('queue repeat excludes older listening history and respects removal', () => {
  const queue = new QueueManager();
  queue.addMany(['Old', 'A', 'B', 'C'].map(track));
  queue.next();
  queue.next();
  queue.loopMode = 'queue';
  assert.equal(queue.next().title, 'B');
  queue.remove(0); // Remove C.
  assert.equal(queue.next().title, 'A');
  assert.equal(queue.next().title, 'B');
});

test('jump, restore, and previous preserve queue entries across a repeat', () => {
  const queue = new QueueManager();
  queue.addMany(['A', 'B', 'C', 'D'].map(track));
  queue.loopMode = 'queue';
  queue.next();
  assert.equal(queue.jump(1).title, 'C');
  const restored = QueueManager.fromSnapshot(JSON.parse(JSON.stringify(queue.toSnapshot())));
  assert.equal(restored.next().title, 'C');
  assert.equal(restored.previous().title, 'B');
  assert.deepEqual(restored.tracks.map(t => t.title), ['C', 'D', 'A']);
});

test('stale queue actions leave the new occupants of the selected slots alone', async () => {
  const music = musicManager();
  const queue = music.getQueue('guild');
  queue.addMany(['Duplicate', 'Duplicate', 'Last'].map(track));
  const [first, second, last] = queue.tracks;
  assert.equal(await music.removeQueuedTrack('guild', 0, first.queueId), true);
  assert.equal(await music.removeQueuedTrack('guild', 0, first.queueId), false);
  assert.equal(await music.jumpTo('guild', 0, first.queueId), false);
  assert.equal(await music.moveQueuedTrack('guild', 0, 1, second.queueId, first.queueId), false);
  assert.deepEqual(queue.tracks, [second, last]);
  assert.equal(await music.moveQueuedTrack('guild', 0, 1, second.queueId, last.queueId), true);
  assert.deepEqual(queue.tracks, [last, second]);
});

test('temporarily blocked YouTube still falls back to ytmsearch when SoundCloud fails', async () => {
  const music = musicManager();
  music.markYouTubeBlocked('All clients failed');
  const queries = [];
  const played = [];
  const node = {
    name: 'local', state: 1,
    rest: {
      async resolve(identifier) {
        queries.push(identifier);
        if (identifier.startsWith('scsearch:') || identifier.startsWith('https://')) {
          return { loadType: 'error', data: { message: 'Did not detect any supported formats' } };
        }
        return {
          loadType: 'track',
          data: { encoded: 'yt-fallback', info: { title: 'Song', author: 'Artist', uri: 'https://youtu.be/abc', identifier: 'abc', length: 120000, isStream: false, sourceName: 'youtube' } },
        };
      },
    },
  };
  music.shoukaku.nodes.set(node.name, node);
  music.shoukaku.players.set('guild', {
    node,
    paused: false,
    position: 0,
    async playTrack(payload) { played.push(payload); },
    async stopTrack() {},
  });

  const ok = await music.playTrack('guild', { ...track('Song'), source: 'youtube', url: 'https://youtu.be/abc' });
  assert.equal(ok, true);
  assert.equal(queries[0].startsWith('scsearch:'), true);
  assert.equal(queries.some((q) => q.startsWith('ytmsearch:')), true);
  assert.equal(played[0].track.encoded, 'yt-fallback');
});

test('seek clamps position and preserves paused state across Shoukaku update', async () => {
  const music = musicManager();
  const queue = music.getQueue('guild');
  queue.current = { ...track('Song'), duration: 100_000 };
  const player = {
    paused: true,
    position: 10_000,
    async seekTo(pos) {
      // Mimic Shoukaku's update({ position }) clearing paused when noReplace=false.
      this.paused = false;
      this.position = pos;
    },
  };
  music.shoukaku.players.set('guild', player);

  assert.equal(await music.seek('guild', 45_000), true);
  assert.equal(player.position, 45_000);
  assert.equal(player.paused, true);
  assert.equal(music.getState('guild').isPaused, true);
  assert.equal(music.getState('guild').isPlaying, false);
});

test('setVolume preserves paused state across Shoukaku update', async () => {
  const music = musicManager();
  const queue = music.getQueue('guild');
  queue.current = { ...track('Song'), duration: 100_000 };
  const player = {
    paused: true,
    volume: 80,
    async setGlobalVolume(volume) {
      // Mimic Shoukaku's update({ volume }) clearing paused when noReplace=false.
      this.paused = false;
      this.volume = volume;
    },
  };
  music.shoukaku.players.set('guild', player);

  assert.equal(await music.setVolume('guild', 35), true);
  assert.equal(player.volume, 35);
  assert.equal(queue.volume, 35);
  assert.equal(player.paused, true);
  assert.equal(music.getState('guild').isPaused, true);
});

test('playPrevious restart preserves paused state and installs seek guard', async () => {
  const music = musicManager();
  const queue = music.getQueue('guild');
  queue.current = { ...track('Song'), duration: 100_000 };
  const player = {
    paused: true,
    position: 15_000,
    async seekTo(pos) {
      this.paused = false;
      this.position = pos;
    },
  };
  music.shoukaku.players.set('guild', player);

  assert.equal(await music.playPrevious('guild'), true);
  assert.equal(player.position, 0);
  assert.equal(player.paused, true);
  assert.equal(music.seekGuards.get('guild')?.targetMs, 0);
});

test('direct YouTube URLs resolve the exact video before title search while Spotify searches ytmsearch', async () => {
  const music = musicManager();
  const queries = [];
  const node = {
    name: 'local', state: 1,
    rest: {
      async resolve(identifier) {
        queries.push(identifier);
        return {
          loadType: 'track',
          data: {
            encoded: `enc:${identifier}`,
            info: { title: 'Exact Match', author: 'Creator', uri: identifier, identifier: 'id1', length: 120000, isStream: false, sourceName: 'youtube' },
          },
        };
      },
    },
  };
  music.shoukaku.nodes.set(node.name, node);
  music.shoukaku.players.set('guild', {
    node,
    paused: false,
    position: 0,
    async playTrack() {},
    async stopTrack() {},
  });

  await music.playTrack('guild', {
    ...track('Entharo Mahanu'),
    source: 'youtube',
    url: 'https://www.youtube.com/watch?v=K82MUu4FM04',
    identifier: 'K82MUu4FM04',
  });
  assert.equal(queries[0], 'https://www.youtube.com/watch?v=K82MUu4FM04');

  queries.length = 0;
  await music.playTrack('guild', {
    ...track('Spotify Song'),
    author: 'Some Artist',
    source: 'spotify',
    url: 'https://open.spotify.com/track/123456',
    identifier: '123456',
  });
  assert.equal(queries[0], 'ytmsearch:Spotify Song Some Artist');
});

test('search combines YouTube Music and YouTube results and ranks query matches higher', async () => {
  const music = musicManager();
  const node = {
    name: 'local', state: 1,
    rest: {
      async resolve(identifier) {
        if (identifier.startsWith('ytmsearch:')) {
          return {
            loadType: 'search',
            data: [
              { encoded: 'ytm1', info: { title: 'Unrelated YTM Song', author: 'Other', uri: 'https://youtube.com/watch?v=ytm1', identifier: 'ytm1', length: 100000 } },
            ],
          };
        }
        return {
          loadType: 'search',
          data: [
            { encoded: 'yt1', info: { title: 'Kudhase mannath video', author: 'Creator', uri: 'https://youtube.com/watch?v=yt1', identifier: 'yt1', length: 100000 } },
          ],
        };
      },
    },
  };
  music.shoukaku.nodes.set(node.name, node);

  const res = await music.search('Kudhase mannath');
  assert.equal(res.loadType, 'search');
  assert.equal(res.data.length, 2);
  assert.equal(res.data[0].info.identifier, 'yt1');
});

test('advances to the next queued track when TrackEndEvent has re-encoded track without userData', async () => {
  const music = musicManager();
  const played = [];
  const node = {
    name: 'local', state: 1,
    rest: {
      async resolve(identifier) {
        const id = identifier.includes('first') ? 'first-id' : 'second-id';
        return {
          loadType: 'track',
          data: {
            encoded: `enc-${id}`,
            info: { title: id, author: 'Artist', uri: `https://youtube.com/watch?v=${id}`, identifier: id, length: 120000, isStream: false, sourceName: 'youtube' },
          },
        };
      },
    },
  };
  const player = {
    node,
    paused: false,
    position: 0,
    async playTrack(payload) { played.push(payload); },
    async stopTrack() {},
  };
  music.shoukaku.nodes.set(node.name, node);
  music.shoukaku.players.set('guild', player);

  const first = { ...track('First'), identifier: 'first-id', url: 'https://youtube.com/watch?v=first-id', source: 'youtube' };
  const second = { ...track('Second'), identifier: 'second-id', url: 'https://youtube.com/watch?v=second-id', source: 'youtube' };

  await music.playWebTracks('guild', [first, second], 'play');
  const attempt = music.playbackAttempts.get('guild');
  await music.confirmStream('guild', attempt);

  await music.handleTrackEnd('guild', player, {
    type: 'TrackEndEvent',
    reason: 'finished',
    track: {
      encoded: 're-encoded-different-bytes',
      info: { title: 'First', author: 'Artist', uri: 'https://youtube.com/watch?v=first-id', identifier: 'first-id' },
      userData: {},
    },
  });

  assert.equal(music.getQueue('guild').current.identifier, 'second-id');
  assert.equal(played.length, 2);
  assert.equal(played[1].track.encoded, 'enc-second-id');

  // Clean up second track's stream start timer cleanly.
  const secondAttempt = music.playbackAttempts.get('guild');
  await music.confirmStream('guild', secondAttempt);
});

test('advances to the next queued track when TrackEndEvent ends with cleanup and recovery fails', async () => {
  const music = musicManager();
  const played = [];
  let failSecondCheck = false;
  const node = {
    name: 'local', state: 1,
    rest: {
      async resolve(identifier) {
        if (identifier.includes('second-id')) {
          return {
            loadType: 'track',
            data: {
              encoded: 'enc-second-id',
              info: { title: 'Second', author: 'Artist', uri: 'https://youtube.com/watch?v=second-id', identifier: 'second-id', length: 120000, isStream: false, sourceName: 'youtube' },
            },
          };
        }
        if (failSecondCheck) {
          return { loadType: 'empty', data: [] };
        }
        return {
          loadType: 'track',
          data: {
            encoded: 'enc-first-id',
            info: { title: 'First', author: 'Artist', uri: 'https://youtube.com/watch?v=first-id', identifier: 'first-id', length: 120000, isStream: false, sourceName: 'youtube' },
          },
        };
      },
    },
  };
  const player = {
    node,
    paused: false,
    position: 0,
    async playTrack(payload) { played.push(payload); },
    async stopTrack() {},
  };
  music.shoukaku.nodes.set(node.name, node);
  music.shoukaku.players.set('guild', player);

  const first = { ...track('First'), identifier: 'first-id', url: 'https://youtube.com/watch?v=first-id', source: 'youtube' };
  const second = { ...track('Second'), identifier: 'second-id', url: 'https://youtube.com/watch?v=second-id', source: 'youtube' };

  await music.playWebTracks('guild', [first, second], 'play');
  await music.confirmStream('guild', music.playbackAttempts.get('guild'));
  failSecondCheck = true;

  await music.handleTrackEnd('guild', player, {
    type: 'TrackEndEvent',
    reason: 'cleanup',
    track: {
      encoded: 'enc-first-id',
      info: { title: 'First', author: 'Artist', uri: 'https://youtube.com/watch?v=first-id', identifier: 'first-id' },
    },
  });

  // Allow queued recovery operation from failStream to settle
  await music.runGuildOperation('guild', async () => {});

  assert.equal(music.getQueue('guild').current.identifier, 'second-id');
  assert.equal(played.length, 2);
  await music.confirmStream('guild', music.playbackAttempts.get('guild'));
});
