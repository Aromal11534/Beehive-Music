const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('discord.js');
const { MusicManager } = require('../src/music/MusicManager');
const { QueueManager } = require('../src/music/QueueManager');
const { AudioCacheService } = require('../src/services/AudioCacheService');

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

test('preloads next 15 queued tracks in background and reuses preloaded encoded tracks', async () => {
  const music = musicManager();
  const resolveCalls = [];
  const played = [];
  const node = {
    name: 'local', state: 1,
    rest: {
      async resolve(identifier) {
        resolveCalls.push(identifier);
        const match = identifier.match(/id-(\d+)/);
        const num = match ? match[1] : '0';
        return {
          loadType: 'track',
          data: {
            encoded: `enc-${num}`,
            info: {
              title: `Song ${num}`,
              author: 'Artist',
              uri: `https://youtube.com/watch?v=id-${num}`,
              identifier: `id-${num}`,
              length: 120000,
              isStream: false,
              sourceName: 'youtube',
            },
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

  const batch = Array.from({ length: 20 }, (_, i) => ({
    ...track(`Song ${i}`),
    identifier: `id-${i}`,
    url: `https://youtube.com/watch?v=id-${i}`,
    source: 'youtube',
  }));

  try {
    await music.playWebTracks('guild', batch, 'play');
    await music.preloadQueue('guild');

    const queue = music.getQueue('guild');
    // Track 0 is playing; first 15 queued tracks (1..15) should be preloaded, 16..19 wait outside window.
    assert.equal(queue.tracks.slice(0, 15).every((t) => Boolean(t.encoded && t.preloadedAt)), true);
    assert.equal(queue.tracks.slice(15).every((t) => !t.encoded && !t.preloadedAt), true);

    // Skipping to track 1 must reuse the preloaded encoded payload without resolving id-1 again.
    const callsBeforeSkip = resolveCalls.length;
    assert.equal(await music.skip('guild'), true);
    assert.equal(played.at(-1).track.encoded, 'enc-1');
    assert.equal(resolveCalls.slice(callsBeforeSkip).some((url) => url.endsWith('=id-1')), false);

    // Advancing shifted track 16 into slot 14 (top 15), so background preload warms it too.
    await music.preloadQueue('guild');
    assert.equal(queue.tracks[14].identifier, 'id-16');
    assert.equal(Boolean(queue.tracks[14].encoded && queue.tracks[14].preloadedAt), true);
  } finally {
    await music.stop('guild');
  }
});

test('pre-downloads upcoming audio files into cache, resolves local encoded while preserving metadata, and safely blocks raw local paths', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beehive-audio-cache-'));
  const downloadedIds = [];
  const audioCache = new AudioCacheService({
    cacheDir: tempDir,
    maxFiles: 3,
    downloader: async (target, tempPrefix) => {
      downloadedIds.push(target.key);
      fs.writeFileSync(`${tempPrefix}.webm`, Buffer.from('fake-webm-audio-data'));
    },
  });

  const redis = { async set() {}, async publish() {}, async del() {} };
  const music = new MusicManager(new Client({ intents: [] }), redis, { audioCache });
  const resolveCalls = [];
  const played = [];
  const node = {
    name: 'local',
    state: 1,
    rest: {
      async resolve(identifier) {
        resolveCalls.push(identifier);
        if (identifier.startsWith(tempDir)) {
          return {
            loadType: 'track',
            data: {
              encoded: `local-enc-${path.basename(identifier)}`,
              info: { title: path.basename(identifier), author: 'Local', uri: identifier, identifier, length: 180000, isStream: false, sourceName: 'local' },
            },
          };
        }
        const idMatch = identifier.match(/v=([a-zA-Z0-9_-]{11})/);
        const vid = idMatch ? idMatch[1] : 'vid00000001';
        return {
          loadType: 'track',
          data: {
            encoded: `yt-enc-${vid}`,
            info: { title: `Song ${vid}`, author: 'Artist', uri: `https://www.youtube.com/watch?v=${vid}`, identifier: vid, length: 180000, isStream: false, sourceName: 'youtube' },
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

  const mkTrack = (idx) => {
    const vid = `abcdefgh00${idx}`;
    return {
      title: `Track ${idx}`,
      author: 'Artist',
      url: `https://www.youtube.com/watch?v=${vid}`,
      identifier: vid,
      source: 'youtube',
      duration: 180000,
      requestedBy: 'Listener',
    };
  };

  try {
    // Reject unsafe local/file inputs on search and direct candidate building
    assert.equal(await music.search('/etc/passwd'), undefined);
    assert.equal(await music.search('file:///etc/passwd'), undefined);
    assert.equal(await music.search('local:/etc/passwd'), undefined);

    const tracks = [mkTrack(1), mkTrack(2), mkTrack(3)];
    await music.playWebTracks('guild', tracks, 'play');
    await music.preloadQueue('guild');

    // First track cached & played via local file while preserving YouTube metadata (not local filename)
    assert.equal(played[0].track.encoded, 'local-enc-yt_abcdefgh001.webm');
    assert.equal(music.getState('guild').currentTrack.title, 'Song abcdefgh001');
    assert.equal(music.getState('guild').currentTrack.source, 'youtube');
    assert.equal(downloadedIds.includes('yt_abcdefgh002'), true);
    assert.equal(downloadedIds.includes('yt_abcdefgh003'), true);

    // Skipping uses preloaded local encoded directly without downloading again
    const downloadsBeforeSkip = downloadedIds.length;
    assert.equal(await music.skip('guild'), true);
    assert.equal(played.at(-1).track.encoded, 'local-enc-yt_abcdefgh002.webm');
    assert.equal(downloadedIds.length, downloadsBeforeSkip);
    assert.equal(resolveCalls.some((q) => q.includes('/etc/passwd')), false);
  } finally {
    await music.stop('guild');
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('AudioCacheService prunes oldest unused files and MusicManager removes bad cached file on failure to recover via YouTube', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beehive-audio-lru-'));
  let downloadSeq = 0;
  const audioCache = new AudioCacheService({
    cacheDir: tempDir,
    maxFiles: 2,
    downloader: async (_target, tempPrefix) => {
      downloadSeq++;
      const p = `${tempPrefix}.webm`;
      fs.writeFileSync(p, Buffer.from(`audio-${downloadSeq}`));
    },
  });

  const t1 = { title: 'One', author: 'A', url: 'https://www.youtube.com/watch?v=vid_0000001', identifier: 'vid_0000001', source: 'youtube', duration: 60000, requestedBy: 'L' };
  const t2 = { title: 'Two', author: 'A', url: 'https://www.youtube.com/watch?v=vid_0000002', identifier: 'vid_0000002', source: 'youtube', duration: 60000, requestedBy: 'L' };
  const t3 = { title: 'Three', author: 'A', url: 'https://www.youtube.com/watch?v=vid_0000003', identifier: 'vid_0000003', source: 'youtube', duration: 60000, requestedBy: 'L' };

  try {
    const p1 = await audioCache.ensureCached(t1);
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(p1, oldTime, oldTime);
    audioCache.markInUse(p1, true);
    const p2 = await audioCache.ensureCached(t2);
    const midTime = new Date(Date.now() - 30_000);
    fs.utimesSync(p2, midTime, midTime);

    // Adding t3 while p1 is active/in-use must keep p1 and prune unlocked p2
    const p3 = await audioCache.ensureCached(t3);
    assert.equal(fs.existsSync(p1), true);
    assert.equal(fs.existsSync(p2), false);
    assert.equal(fs.existsSync(p3), true);
    audioCache.markInUse(p1, false);

    // When local file playback fails, MusicManager removes corrupt file and falls back to YouTube
    const redis = { async set() {}, async publish() {}, async del() {} };
    const music = new MusicManager(new Client({ intents: [] }), redis, { audioCache });
    const played = [];
    const node = {
      name: 'local',
      state: 1,
      rest: {
        async resolve(identifier) {
          if (identifier.startsWith(tempDir)) {
            return {
              loadType: 'track',
              data: { encoded: 'local-corrupt', info: { title: 'corrupt', author: 'Local', uri: identifier, identifier, length: 60000, isStream: false, sourceName: 'local' } },
            };
          }
          return {
            loadType: 'track',
            data: { encoded: 'yt-stream-fallback', info: { title: 'One', author: 'A', uri: 'https://www.youtube.com/watch?v=vid_0000001', identifier: 'vid_0000001', length: 60000, isStream: false, sourceName: 'youtube' } },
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

    await music.playWebTracks('guild', [t1], 'play');
    assert.equal(played[0].track.encoded, 'local-corrupt');
    const attempt = music.playbackAttempts.get('guild');
    music.failStream('guild', player, attempt, attempt.stream);
    await music.runGuildOperation('guild', async () => {});

    assert.equal(fs.existsSync(p1), false);
    assert.equal(played.at(-1).track.encoded, 'yt-stream-fallback');
    await music.stop('guild');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('preloading skips oversized tracks without deleting queue entries and keeps policy enforced on play', async () => {
  const music = musicManager();
  const node = {
    name: 'local', state: 1,
    rest: {
      async resolve(identifier) {
        const isFirst = identifier.includes('short-id');
        return {
          loadType: 'track',
          data: {
            encoded: isFirst ? 'enc-short' : 'enc-long',
            info: {
              title: isFirst ? 'Short' : 'Long',
              author: 'Artist',
              uri: identifier,
              identifier: isFirst ? 'short-id' : 'long-id',
              length: isFirst ? 3000 : 12000,
              isStream: false,
              sourceName: 'youtube',
            },
          },
        };
      },
    },
  };
  const player = {
    node,
    paused: false,
    position: 0,
    async playTrack() {},
    async stopTrack() {},
  };
  music.shoukaku.nodes.set(node.name, node);
  music.shoukaku.players.set('guild', player);

  const shortTrack = { ...track('Short'), identifier: 'short-id', url: 'https://youtube.com/watch?v=short-id', source: 'youtube', maxDurationMs: 5000 };
  const longTrack = { ...track('Long'), identifier: 'long-id', url: 'https://youtube.com/watch?v=long-id', source: 'youtube', maxDurationMs: 5000 };

  try {
    await music.playWebTracks('guild', [shortTrack, longTrack], 'play');
    await music.preloadQueue('guild');

    const queued = music.getQueue('guild').tracks[0];
    assert.equal(queued.encoded, undefined);
    assert.equal(queued.preloadedAt, undefined);
  } finally {
    await music.stop('guild');
  }
});

test('private URLs and relative local paths are never passed directly to Lavalink resolve', async () => {
  const music = musicManager();
  const queries = [];
  const node = {
    name: 'local', state: 1,
    rest: {
      async resolve(identifier) {
        queries.push(identifier);
        return { loadType: 'empty', data: [] };
      },
    },
  };
  music.shoukaku.nodes.set(node.name, node);
  music.shoukaku.players.set('guild', { node, async stopTrack() {} });

  const candidates = music.buildCandidateIdentifiers({
    title: 'Unknown Track',
    author: 'Unknown',
    url: 'http://127.0.0.1:8001/internal',
    identifier: 'plugins/secret.jar',
    source: 'unknown',
    duration: 0,
    requestedBy: 'Listener',
  }).candidateIdentifiers;

  assert.equal(candidates.includes('http://127.0.0.1:8001/internal'), false);
  assert.equal(candidates.includes('plugins/secret.jar'), false);

  await assert.equal(await music.search('../application.yml'), undefined);
  await music.search('http://169.254.169.254/latest/meta-data/');
  assert.equal(queries.includes('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(queries.every((q) => q.startsWith('ytmsearch:') || q.startsWith('ytsearch:') || q.startsWith('scsearch:')), true);
});

test('waits for full audio buffer before playing and publishes isBuffering state until complete', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beehive-buffer-gate-'));
  let finishDownload;
  const downloadStarted = new Promise((resolve) => {
    var notify = resolve;
    var trigger = null;
    finishDownload = { notify, get trigger() { return trigger; }, set trigger(fn) { trigger = fn; } };
  });

  const audioCache = new AudioCacheService({
    cacheDir: tempDir,
    maxFiles: 3,
    downloader: async (_target, tempPrefix) => {
      finishDownload.notify();
      await new Promise((resolve) => {
        finishDownload.trigger = resolve;
      });
      fs.writeFileSync(`${tempPrefix}.webm`, Buffer.from('full-buffered-audio'));
    },
  });

  const publishedStates = [];
  const redis = {
    async set() {},
    async del() {},
    async publish(channel, msg) {
      if (channel === 'player:guild') {
        publishedStates.push(JSON.parse(msg));
      }
    },
  };
  const music = new MusicManager(new Client({ intents: [] }), redis, { audioCache });
  const played = [];
  const node = {
    name: 'local',
    state: 1,
    rest: {
      async resolve(identifier) {
        if (identifier.startsWith(tempDir)) {
          return {
            loadType: 'track',
            data: {
              encoded: 'local-fully-buffered',
              info: { title: 'Buffered Local', author: 'Local', uri: identifier, identifier, length: 180000, isStream: false, sourceName: 'local' },
            },
          };
        }
        return {
          loadType: 'track',
          data: {
            encoded: 'yt-remote-stream',
            info: { title: 'Buffering Song', author: 'Artist', uri: 'https://www.youtube.com/watch?v=buf_0000001', identifier: 'buf_0000001', length: 180000, isStream: false, sourceName: 'youtube' },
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

  try {
    const playPromise = music.playWebTracks(
      'guild',
      [{
        title: 'Buffering Song',
        author: 'Artist',
        url: 'https://www.youtube.com/watch?v=buf_0000001',
        identifier: 'buf_0000001',
        source: 'youtube',
        duration: 180000,
        requestedBy: 'Listener',
      }],
      'play'
    );

    await downloadStarted;
    // Must not start playing yet while audio download is still in progress
    assert.equal(played.length, 0);
    assert.equal(publishedStates.some((s) => s.isBuffering === true && s.isPlaying === false), true);

    finishDownload.trigger();
    assert.equal(await playPromise, true);
    assert.equal(played.length, 1);
    assert.equal(played[0].track.encoded, 'local-fully-buffered');
    assert.equal(music.getState('guild').isBuffering, false);
    assert.equal(music.getState('guild').bufferProgress, 100);
    assert.equal(music.getState('guild').isPlaying, true);
  } finally {
    await music.stop('guild');
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('setPreloadMode toggles between full buffer mode and instant mode', async () => {
  const music = musicManager();
  assert.equal(music.getState('guild').preloadMode, true);
  await music.setPreloadMode('guild', false);
  assert.equal(music.getState('guild').preloadMode, false);

  const snapshot = music.getQueue('guild').toSnapshot();
  const { QueueManager } = require('../src/music/QueueManager');
  assert.equal(QueueManager.fromSnapshot(snapshot).preloadMode, false);

  await music.setPreloadMode('guild', true);
  assert.equal(music.getState('guild').preloadMode, true);
});

test('joinChannel destroys stale disconnected voice player and rejoins Discord voice', async () => {
  const music = musicManager();
  const botId = 'bot-user-1';
  Object.defineProperty(music.client, 'user', { value: { id: botId }, configurable: true });

  const guild = {
    id: 'guild-1',
    shardId: 0,
    channels: { cache: new Map() },
    voiceStates: { cache: new Map([[botId, { channelId: null }]]) },
    members: { me: { voice: { channelId: null } } },
  };
  music.client.guilds.cache.set('guild-1', guild);

  let leftCount = 0;
  let joinedPayload = null;
  let destroyedCount = 0;
  const newPlayer = {
    volume: 100,
    on() {},
    async setGlobalVolume(v) { this.volume = v; },
    async destroy() { destroyedCount++; },
    clean() {},
  };

  music.shoukaku.nodes.set('local', { name: 'local', state: 1 });
  music.shoukaku.players.set('guild-1', {
    volume: 100,
    async destroy() { destroyedCount++; },
    clean() {},
  });
  music.shoukaku.connections.set('guild-1', {
    channelId: null,
    sessionId: 'stale-session',
    serverUpdate: { endpoint: 'old.discord.media' },
    state: 3, // DISCONNECTED
    disconnect() {},
  });
  music.shoukaku.leaveVoiceChannel = async (gid) => {
    leftCount++;
    music.shoukaku.connections.delete(gid);
    music.shoukaku.players.delete(gid);
  };
  music.shoukaku.joinVoiceChannel = async (opts) => {
    joinedPayload = opts;
    music.shoukaku.players.set(opts.guildId, newPlayer);
    music.shoukaku.connections.set(opts.guildId, {
      channelId: opts.channelId,
      sessionId: 'fresh-session',
      serverUpdate: { endpoint: 'new.discord.media' },
      state: 1, // CONNECTED
    });
    return newPlayer;
  };
  music.connectLavalink = async () => {};

  const player = await music.joinChannel('guild-1', 'vc-999');
  assert.equal(leftCount, 1);
  assert.deepEqual(joinedPayload, { guildId: 'guild-1', channelId: 'vc-999', shardId: 0, deaf: true });
  assert.equal(player, newPlayer);
  assert.equal(destroyedCount, 0);

  // External disconnect cleans up dead player & clears current track while preserving queued tracks
  const queue = music.getQueue('guild-1');
  queue.current = track('Now');
  queue.add(track('Next'));
  assert.equal(await music.handleExternalVoiceDisconnect('guild-1'), true);
  assert.equal(leftCount, 2);
  assert.equal(music.shoukaku.players.has('guild-1'), false);
  assert.equal(music.shoukaku.connections.has('guild-1'), false);
  assert.equal(queue.current, null);
  assert.equal(queue.tracks.length, 1);
  assert.equal(queue.tracks[0].title, 'Next');
});
