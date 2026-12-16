/**
 * Music Manager — manages per-guild players and Shoukaku integration
 */

import { randomUUID } from 'node:crypto';
import { Client } from 'discord.js';
import { Shoukaku, Connectors, Player, LoadType, type LavalinkResponse, type Node, type NodeOption, type Track, type TrackEndEvent, type TrackExceptionEvent } from 'shoukaku';
import { config } from '../config';
import { QueueManager, QueueSnapshot } from './QueueManager';
import { QueueTrack, GuildPlayerState } from '../types';
import { RedisService } from '../services/RedisService';

const QUEUE_STATE_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_CONSECUTIVE_PLAYBACK_FAILURES = 10;
const STREAM_START_TIMEOUT_MS = 12_000;
const PLAYBACK_RECOVERY_BUDGET_MS = 32_000;

// Lavalink includes the track in exception events in addition to the fields
// declared by Shoukaku. Older nodes may send just the encoded string.
type PlaybackException = TrackExceptionEvent & { track?: Track | string; message?: string };

class PlaybackPolicyError extends Error {}

function fitsDurationLimit(track: Track, limit?: number): boolean {
  return !limit || (!track.info.isStream && track.info.length <= limit);
}

function normalizeCredit(value: string): string {
  return value.normalize('NFKC').toLowerCase()
    .replace(/\s*-\s*topic$/i, '')
    .replace(/\s*[(\[]official (?:music )?(?:audio|video)[)\]]/gi, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function matchesRecording(track: QueueTrack, candidate: Track): boolean {
  const info = candidate.info;
  if (info.uri && info.uri === track.url) return true;
  if (info.sourceName === track.source && info.identifier && info.identifier === track.identifier) return true;
  const title = normalizeCredit(track.title);
  const artist = normalizeCredit(track.author);
  const foundTitle = normalizeCredit(info.title || '');
  const foundArtist = normalizeCredit(info.author || '');
  const artistAndTitle = `${artist} ${title}`;
  const creditedTitle = foundTitle === artistAndTitle || foundTitle === `${title} ${artist}`;
  if (!title || (foundTitle !== title && !creditedTitle)) return false;
  if (artist && !['unknown', 'unknown artist'].includes(artist) && artist !== foundArtist && !creditedTitle) return false;
  return !track.duration || !info.length
    || Math.abs(info.length - track.duration) <= Math.max(10_000, track.duration * 0.05);
}

interface StreamSubmission {
  id: string;
  encoded: string;
  started: boolean;
  playing: boolean;
  failed: boolean;
  timer?: NodeJS.Timeout;
}

interface PlaybackReceipt {
  ready: Promise<boolean>;
}

interface PlaybackAttempt extends PlaybackReceipt {
  track: QueueTrack;
  generation: number;
  triedNodes: Set<string>;
  triedTracks: Set<string>;
  triedQueries: Set<string>;
  deadline: number;
  stream?: StreamSubmission;
  settle: (started: boolean) => void;
  announced: boolean;
}

export class MusicManager {
  public shoukaku: Shoukaku;
  public queues: Map<string, QueueManager> = new Map();
  private client: Client;
  private redis: RedisService;
  private nodes: NodeOption[];
  private connectPromise: Promise<void> | null = null;
  private nodeReconnectTimers = new Map<string, NodeJS.Timeout>();
  private playbackAttempts = new Map<string, PlaybackAttempt>();
  private consecutivePlaybackFailures = new Map<string, number>();
  private playbackGenerations = new Map<string, number>();
  private guildOperations = new Map<string, Promise<void>>();
  private seekGuards = new Map<string, { targetMs: number; expiresAt: number }>();
  private youtubeBlockedUntil: number = 0;

  public isYouTubeBlocked(): boolean {
    return Date.now() < this.youtubeBlockedUntil;
  }

  public markYouTubeBlocked(reason?: string): void {
    const durationMs = 15 * 60 * 1000; // 15 minutes
    this.youtubeBlockedUntil = Date.now() + durationMs;
    console.warn(`[Player] YouTube marked as blocked for next 15 minutes (${reason ?? 'bot mitigations'})`);
  }

  constructor(client: Client, redis: RedisService) {
    this.client = client;
    this.redis = redis;

    this.nodes = [
      { name: 'local', url: `${config.lavalink.host}:${config.lavalink.port}`, auth: config.lavalink.password, secure: false, group: 'primary' }
    ];

    this.shoukaku = new Shoukaku(new Connectors.DiscordJS(client), [], {
      moveOnDisconnect: true,
      resume: true,
      resumeTimeout: 30,
      reconnectTries: 10,
      // Shoukaku expects seconds here (it multiplies this value by 1000).
      reconnectInterval: 5,
      restTimeout: 10,
      nodeResolver: (nodes) => this.getConnectedNodes(nodes)[0]
    });

    this.shoukaku.on('ready', (name) => {
      this.clearNodeReconnectTimer(name);
      console.log(`[Lavalink] Node ${name} connected`);
    });
    this.shoukaku.on('error', (name, error) => console.error(`[Lavalink] Node ${name} error:`, error));
    this.shoukaku.on('close', (name, code, reason) => console.warn(`[Lavalink] Node ${name} closed (${code}): ${reason}`));
  }

  async connectLavalink(): Promise<void> {
    this.addMissingLavalinkNodes();
    if (this.getConnectedNodes().length > 0) return;

    if (!this.connectPromise) {
      this.connectPromise = this.connectLavalinkWithRetry().finally(() => {
        this.connectPromise = null;
      });
    }

    return this.connectPromise;
  }

  private async connectLavalinkWithRetry(): Promise<void> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      this.addMissingLavalinkNodes();

      if (await this.waitForConnectedNode(3000)) return;

      console.warn(`[Lavalink] Nodes not ready; retrying (${attempt}/3)`);

      await this.sleep(2000);
    }

    throw new Error('Lavalink nodes did not become available');
  }

  private addMissingLavalinkNodes(): void {
    for (const node of this.nodes) {
      if (!this.shoukaku.nodes.has(node.name)) {
        console.log(`[Lavalink] Adding node ${node.name} (${node.group ?? 'default'})`);
        this.addLavalinkNode(node);
      }
    }
  }

  private addLavalinkNode(options: NodeOption): void {
    this.shoukaku.addNode(options);
    // Shoukaku removes failed nodes from its map but does not forward the
    // Node-level disconnect event through the manager in v4.3.0.
    this.shoukaku.nodes.get(options.name)?.once('disconnect', () => {
      console.warn(`[Lavalink] Node ${options.name} disconnected`);
      this.scheduleNodeReconnect(options.name);
    });
  }

  private clearNodeReconnectTimer(name: string): void {
    const timer = this.nodeReconnectTimers.get(name);
    if (!timer) return;
    clearTimeout(timer);
    this.nodeReconnectTimers.delete(name);
  }

  private scheduleNodeReconnect(name: string): void {
    if (this.nodeReconnectTimers.has(name)) return;
    const options = this.nodes.find((node) => node.name === name);
    if (!options) return;

    const timer = setTimeout(() => {
      this.nodeReconnectTimers.delete(name);
      const existing = this.shoukaku.nodes.get(name);
      if (existing?.state === 1 || existing?.state === 0) return;

      if (existing) this.shoukaku.removeNode(name, 'Recreating disconnected node');
      console.log(`[Lavalink] Re-adding disconnected node ${name}`);
      this.addLavalinkNode(options);
    }, 5000);

    this.nodeReconnectTimers.set(name, timer);
  }

  private getConnectedNodes(nodes = this.shoukaku.nodes): Node[] {
    return [...nodes.values()]
      .filter((node) => node.state === 1 /* CONNECTED */)
      .sort((a, b) => {
        if (a.group === 'primary' && b.group !== 'primary') return -1;
        if (b.group === 'primary' && a.group !== 'primary') return 1;
        return a.penalties - b.penalties;
      });
  }

  private async resolveWithFallback(identifier: string): Promise<LavalinkResponse | undefined> {
    await this.connectLavalink();

    const nodes = this.getConnectedNodes();
    if (nodes.length === 0) throw new Error('No Lavalink nodes available');

    for (const node of nodes) {
      try {
        const result = await node.rest.resolve(identifier);
        if (result && result.loadType !== LoadType.EMPTY && result.loadType !== LoadType.ERROR) {
          return result;
        }

        console.warn(`[Lavalink] Node ${node.name} returned ${result?.loadType ?? 'no result'} for ${identifier}; trying next node`);
      } catch (error) {
        console.warn(`[Lavalink] Node ${node.name} failed to resolve ${identifier}; trying next node`, error);
      }
    }

    return undefined;
  }

  private isSpotifyTrack(track: QueueTrack): boolean {
    const url = track.url || track.identifier || '';
    return track.source === 'spotify' || url.includes('spotify.com');
  }

  private getDirectPlayableIdentifier(track: QueueTrack): string | null {
    if (this.isSpotifyTrack(track)) return null;
    if (track.url && /^https?:\/\//i.test(track.url)) {
      return track.url;
    }
    if (track.source === 'youtube' && track.identifier && /^[a-zA-Z0-9_-]{11}$/.test(track.identifier)) {
      return `https://www.youtube.com/watch?v=${track.identifier}`;
    }
    if (track.identifier && /^https?:\/\//i.test(track.identifier)) {
      return track.identifier;
    }
    if (track.url) return track.url;
    return null;
  }

  private async resolveTrackOnNode(node: Node, attempt: PlaybackAttempt): Promise<string | null> {
    const track = attempt.track;
    const cleanTitle = (track.title || '').trim();
    const cleanAuthor = (
      track.author && track.author !== 'Unknown' && track.author !== 'Unknown Artist'
        ? track.author
        : ''
    ).trim();

    const ytBlocked = this.isYouTubeBlocked();
    const directIdentifier = this.getDirectPlayableIdentifier(track);

    // Build candidate identifiers to try in order of preference.
    const candidateIdentifiers: string[] = [];
    const addCandidate = (identifier: string | undefined | null) => {
      if (identifier && !candidateIdentifiers.includes(identifier)) {
        candidateIdentifiers.push(identifier);
      }
    };

    const addSoundCloudCandidates = () => {
      if (!cleanTitle || cleanTitle === 'Unknown Track') return;
      addCandidate(`scsearch:${cleanTitle} ${cleanAuthor}`.trim());
      if (cleanAuthor) addCandidate(`scsearch:${cleanTitle}`);
    };

    const addYouTubeCandidates = () => {
      if (!cleanTitle || cleanTitle === 'Unknown Track') return;
      addCandidate(`ytmsearch:${cleanTitle} ${cleanAuthor}`.trim());
      if (cleanAuthor) addCandidate(`ytmsearch:${cleanTitle}`);
      addCandidate(`ytsearch:${cleanTitle} ${cleanAuthor}`.trim());
    };

    // If YouTube recently errored, try SoundCloud first, but keep the exact
    // track and YouTube fallbacks in case SoundCloud cannot resolve the track.
    if (ytBlocked && (this.isSpotifyTrack(track) || track.source === 'youtube')) {
      addSoundCloudCandidates();
    }

    // Always try the exact requested track URL/ID before title-based search so
    // non-YouTube-Music videos (remixes, mashups, covers, direct URLs) play
    // the exact song the user selected instead of a different ytmsearch match.
    if (directIdentifier) {
      addCandidate(directIdentifier);
    }

    addYouTubeCandidates();
    addSoundCloudCandidates();
    if (!directIdentifier && track.identifier && track.identifier !== cleanTitle) {
      addCandidate(track.identifier);
    }

    for (const identifier of candidateIdentifiers) {
      if (Date.now() >= attempt.deadline) return null;
      try {
        const result = await node.rest.resolve(identifier);
        const tracks = this.extractSearchTracks(result);
        const resolvedTrack = result?.loadType === LoadType.TRACK
          || identifier === directIdentifier
          || identifier === track.identifier
          ? tracks[0]
          : tracks.find((candidate) => matchesRecording(track, candidate));

        if (resolvedTrack?.encoded) {
          const actualDuration = resolvedTrack.info.length ?? 0;
          if (track.maxDurationMs && !fitsDurationLimit(resolvedTrack, track.maxDurationMs)) {
            throw new PlaybackPolicyError(
              `Track exceeds this server's ${Math.floor(track.maxDurationMs / 1000)} second duration limit`
            );
          }

          // Persist Lavalink's trusted metadata instead of caller-supplied values.
          track.encoded = resolvedTrack.encoded;
          track.title = resolvedTrack.info.title || track.title;
          track.author = resolvedTrack.info.author || track.author;
          track.url = resolvedTrack.info.uri || track.url;
          track.identifier = resolvedTrack.info.identifier || track.identifier;
          track.duration = actualDuration;
          track.artworkUrl = resolvedTrack.info.artworkUrl || track.artworkUrl;
          track.source = resolvedTrack.info.sourceName || track.source;
          return resolvedTrack.encoded;
        }

        console.warn(`[Player] Node ${node.name} query "${identifier}" returned no tracks; trying next candidate`);
      } catch (error) {
        if (error instanceof PlaybackPolicyError) throw error;
        console.warn(`[Player] Node ${node.name} failed to resolve query "${identifier}":`, error);
      }
    }

    // Encoded tracks are useful for sources that do not expose a resolvable URI.
    return track.maxDurationMs ? null : track.encoded ?? null;
  }

  private getPlaybackNodes(player: Player, excludedNodes: Set<string> = new Set()): Node[] {
    const connectedNodes = this.getConnectedNodes()
      .filter((node) => !excludedNodes.has(node.name));
    const currentNode = connectedNodes.find((node) => node.name === player.node.name);

    return currentNode
      ? [currentNode, ...connectedNodes.filter((node) => node.name !== currentNode.name)]
      : connectedNodes;
  }

  private async migrateDisconnectedPlayer(
    guildId: string,
    player: Player,
    targetNode: Node
  ): Promise<boolean> {
    const connection = this.shoukaku.connections.get(guildId);
    if (!connection?.serverUpdate || !connection.sessionId || !connection.channelId) {
      console.warn(`[Player] Cannot migrate guild ${guildId}: voice connection is not ready`);
      return false;
    }

    try {
      player.track = null;
      player.position = 0;
      player.node = targetNode;
      await player.sendServerUpdate(connection);
      await player.setGlobalVolume(this.getQueue(guildId).volume);
      console.log(`[Player] Migrated guild ${guildId} to node ${targetNode.name}`);
      return true;
    } catch (error) {
      console.warn(`[Player] Failed to migrate guild ${guildId} to node ${targetNode.name}:`, error);
      return false;
    }
  }

  private async startTrackOnAvailableNode(
    guildId: string,
    player: Player,
    attempt: PlaybackAttempt,
    nodes: Node[]
  ): Promise<boolean> {
    for (const node of nodes) {
      if (!this.isCurrentAttempt(guildId, attempt)) return false;
      attempt.triedNodes.add(node.name);
      let encoded: string | null;
      try {
        encoded = await this.resolveTrackOnNode(node, attempt);
      } catch (error) {
        if (error instanceof PlaybackPolicyError) {
          await this.advanceAfterPlaybackFailure(guildId, attempt);
        }
        throw error;
      }
      if (!this.isCurrentAttempt(guildId, attempt)) return false;
      if (!encoded) continue;

      try {
        if (player.node.name !== node.name) {
          let moved: boolean;
          if (player.node.state !== 1 || !this.shoukaku.nodes.has(player.node.name)) {
            moved = await this.migrateDisconnectedPlayer(guildId, player, node);
          } else {
            // Do not let Shoukaku resume the failed encoding while moving. The
            // freshly resolved encoding is sent immediately after the move.
            player.track = null;
            moved = await player.move(node.name);
          }
          if (!this.isCurrentAttempt(guildId, attempt)) return false;
          if (!moved && player.node.name !== node.name) {
            console.warn(`[Player] Could not move guild ${guildId} to node ${node.name}`);
            continue;
          }
        }

        await this.submitStream(guildId, player, attempt, encoded);
        if (!this.isCurrentAttempt(guildId, attempt)) return false;
        console.log(`[Player] Sent ${attempt.track.title} to node ${node.name} in guild ${guildId}`);
        await this.publishState(guildId);
        return true;
      } catch (error) {
        console.warn(`[Player] Node ${node.name} rejected ${attempt.track.title}:`, error);
      }
    }

    return false;
  }

  private async submitStream(guildId: string, player: Player, attempt: PlaybackAttempt, encoded: string): Promise<void> {
    clearTimeout(attempt.stream?.timer);
    const stream: StreamSubmission = { id: randomUUID(), encoded, started: false, playing: false, failed: false };
    attempt.stream = stream;
    attempt.triedTracks.add(attempt.track.identifier ? `${attempt.track.source}:${attempt.track.identifier}` : encoded);
    this.seekGuards.delete(guildId);
    await player.playTrack({
      track: { encoded, userData: { playId: stream.id } },
      position: 0,
      paused: false,
      volume: this.getQueue(guildId).volume,
    });
    if (!stream.playing && !stream.failed && attempt.stream === stream && this.isCurrentAttempt(guildId, attempt)) {
      this.watchStreamStart(guildId, player, attempt, stream);
    }
  }

  private watchStreamStart(guildId: string, player: Player, attempt: PlaybackAttempt, stream: StreamSubmission): void {
    clearTimeout(stream.timer);
    const timeout = Math.min(STREAM_START_TIMEOUT_MS, attempt.deadline - Date.now());
    stream.timer = setTimeout(() => this.failStream(guildId, player, attempt, stream), Math.max(1, timeout));
  }

  private eventAttempt(
    guildId: string,
    track?: { encoded: string; userData?: { playId?: string }; info?: { identifier?: string; uri?: string; title?: string } } | string
  ): PlaybackAttempt | undefined {
    const attempt = this.playbackAttempts.get(guildId);
    const stream = attempt?.stream;
    if (!attempt || !stream || !track) return;
    // Lavalink can re-encode a track at a different position. Its userData
    // identifies the submission even when the same recording is replayed; if
    // userData is absent (e.g. after a seek/re-encode), fall back to encoded
    // or track identifier/URI matching so the track-end event is never dropped.
    if (typeof track === 'object' && track.userData?.playId) {
      return track.userData.playId === stream.id ? attempt : undefined;
    }
    const encoded = typeof track === 'string' ? track : track.encoded;
    if (encoded && encoded === stream.encoded) return attempt;
    if (typeof track === 'object') {
      if (track.info?.identifier && attempt.track.identifier && track.info.identifier === attempt.track.identifier) {
        return attempt;
      }
      if (track.info?.uri && attempt.track.url && track.info.uri === attempt.track.url) {
        return attempt;
      }
    }
    return undefined;
  }

  private async confirmStream(guildId: string, attempt: PlaybackAttempt): Promise<void> {
    const stream = attempt.stream;
    if (!stream || stream.failed || stream.playing) return;
    clearTimeout(stream.timer);
    stream.playing = true;
    attempt.settle(true);
    this.consecutivePlaybackFailures.delete(guildId);
    if (!attempt.announced) {
      attempt.announced = true;
      await this.publishTrackStart(guildId, attempt.track);
    }
  }

  private failStream(guildId: string, player: Player, attempt: PlaybackAttempt, stream: StreamSubmission): void {
    if (!this.isCurrentAttempt(guildId, attempt) || attempt.stream !== stream || stream.failed) return;
    clearTimeout(stream.timer);
    if (stream.playing) attempt.deadline = Date.now() + PLAYBACK_RECOVERY_BUDGET_MS;
    stream.failed = true;
    stream.playing = false;
    void this.runGuildOperation(guildId, async () => {
      if (!this.isCurrentAttempt(guildId, attempt) || attempt.stream !== stream) return;
      await this.recoverPlayback(guildId, player, attempt);
    }).catch((error) => console.error('[Player] Playback recovery failed:', error));
  }

  private async publishTrackStart(guildId: string, track: QueueTrack): Promise<void> {
    try {
      const payload = {
        guild_discord_id: guildId,
        track_title: track.title,
        track_author: track.author,
        track_url: track.url || track.identifier,
        track_identifier: track.identifier,
        source: track.source,
        duration_ms: track.duration,
        requested_by_discord_id: track.requestedById || null
      };
      console.log('[MusicManager] Publishing track_start:', payload);
      await this.redis.publish('bot_event:track_start', JSON.stringify(payload));
    } catch (error) {
      console.error('[Redis] Failed to publish track_start event:', error);
    }
  }

  private async advanceAfterPlaybackFailure(guildId: string, attempt: PlaybackAttempt): Promise<boolean> {
    if (!this.isCurrentAttempt(guildId, attempt)) return false;

    clearTimeout(attempt.stream?.timer);
    attempt.settle(false);
    this.playbackAttempts.delete(guildId);
    const failures = (this.consecutivePlaybackFailures.get(guildId) ?? 0) + 1;
    this.consecutivePlaybackFailures.set(guildId, failures);

    const queue = this.getQueue(guildId);
    const player = this.shoukaku.players.get(guildId);
    if (player) {
      try {
        await player.stopTrack();
      } catch (error) {
        console.warn(`[Player] Could not stop failed playback in guild ${guildId}:`, error);
      } finally {
        player.track = null;
        player.position = 0;
      }
    }
    queue.current = null;

    if (failures >= MAX_CONSECUTIVE_PLAYBACK_FAILURES) {
      console.error(
        `[Player] Pausing queue in guild ${guildId} after ${failures} consecutive playback failures`
      );
      await this.publishState(guildId);
      return false;
    }

    const nextTrack = queue.next(true);
    if (nextTrack) {
      const generation = this.nextPlaybackGeneration(guildId);
      return this.playTrackLocked(guildId, nextTrack, generation);
    } else {
      await this.publishState(guildId);
      return false;
    }
  }

  private async recoverPlayback(
    guildId: string,
    player: Player,
    attempt: PlaybackAttempt,
    reason?: string
  ): Promise<void> {
    if (!this.isCurrentAttempt(guildId, attempt)) return;
    if (Date.now() >= attempt.deadline) {
      await this.advanceAfterPlaybackFailure(guildId, attempt);
      return;
    }

    let recovered = false;
    const fallbackNodes = this.getPlaybackNodes(player, attempt.triedNodes);
    if (fallbackNodes.length > 0) {
      console.warn(
        `[Player] Retrying ${attempt.track.title} in guild ${guildId} on fallback node`
      );
      recovered = await this.startTrackOnAvailableNode(guildId, player, attempt, fallbackNodes);
    }

    // If node fallback didn't recover, resolve alternate stream sources
    if (!recovered && Date.now() < attempt.deadline) {
      const cleanTitle = (attempt.track.title || '').trim();
      const cleanAuthor = (
        attempt.track.author && attempt.track.author !== 'Unknown' && attempt.track.author !== 'Unknown Artist'
          ? attempt.track.author
          : ''
      ).trim();

      const ytBlocked = this.isYouTubeBlocked() || (reason && (
        reason.includes('All clients failed') ||
        reason.includes('bot') ||
        reason.includes('403') ||
        reason.includes('requires login') ||
        reason.includes('Sign in')
      ));

      const fallbackQueries: string[] = [];
      if (cleanTitle) {
        if (ytBlocked) {
          // Prioritize SoundCloud to instantly recover audio without another failure
          fallbackQueries.push(`scsearch:${cleanTitle} ${cleanAuthor}`.trim());
          if (cleanAuthor) fallbackQueries.push(`scsearch:${cleanTitle}`);
          fallbackQueries.push(`ytmsearch:${cleanTitle} ${cleanAuthor}`.trim());
          fallbackQueries.push(`ytsearch:${cleanTitle} ${cleanAuthor}`.trim());
        } else {
          fallbackQueries.push(`ytmsearch:${cleanTitle} ${cleanAuthor}`.trim());
          fallbackQueries.push(`ytsearch:${cleanTitle} ${cleanAuthor}`.trim());
          fallbackQueries.push(`scsearch:${cleanTitle} ${cleanAuthor}`.trim());
          if (cleanAuthor) fallbackQueries.push(`scsearch:${cleanTitle}`);
        }
      }

      for (const query of fallbackQueries) {
        if (recovered || Date.now() >= attempt.deadline) break;
        if (!this.isCurrentAttempt(guildId, attempt)) break;
        if (attempt.triedQueries.has(query)) continue;
        attempt.triedQueries.add(query);
        try {
          console.warn(`[Player] Searching fallback stream for "${cleanTitle}" via "${query}"`);
          const resolvePromise = Promise.race([
            player.node.rest.resolve(query),
            new Promise<null>((r) => setTimeout(() => r(null), 4000)),
          ]);
          const result = await resolvePromise;
          if (!this.isCurrentAttempt(guildId, attempt)) break;
          const candidates = this.extractSearchTracks(result ?? undefined);

          const isYt = query.startsWith('ytmsearch') || query.startsWith('ytsearch');
          if (isYt) {
            candidates.sort((a, b) => {
              const aTopic = (a?.info?.author || '').toLowerCase().includes('topic') ? 1 : 0;
              const bTopic = (b?.info?.author || '').toLowerCase().includes('topic') ? 1 : 0;
              return bTopic - aTopic;
            });
          }

          const candidate = candidates.find((t) => {
            if (!t?.encoded || !fitsDurationLimit(t, attempt.track.maxDurationMs)) return false;
            const trackKey = t.info?.identifier && t.info?.sourceName
              ? `${t.info.sourceName}:${t.info.identifier}`
              : t.encoded;
            return !attempt.triedTracks.has(trackKey) && t.encoded !== attempt.stream?.encoded;
          });

          if (candidate?.encoded) {
            attempt.track.encoded = candidate.encoded;
            attempt.track.url = candidate.info.uri || attempt.track.url;
            attempt.track.identifier = candidate.info.identifier || attempt.track.identifier;
            attempt.track.duration = candidate.info.length;
            if (candidate.info.sourceName) attempt.track.source = candidate.info.sourceName;

            await this.submitStream(guildId, player, attempt, candidate.encoded);

            console.log(`[Player] Fallback stream (${query.split(':')[0]}) for "${candidate.info.title}" started on node ${player.node.name}`);
            await this.publishState(guildId);
            recovered = true;
            break;
          }
        } catch (queryErr) {
          console.warn(`[Player] Query "${query}" failed during recovery:`, queryErr);
        }
      }
    }

    if (!recovered) {
      await this.advanceAfterPlaybackFailure(guildId, attempt);
    }
  }

  private async handleTrackEnd(guildId: string, player: Player, data: TrackEndEvent): Promise<void> {
    const trackLabel = typeof data.track === 'string' ? 'encoded' : (data.track?.info?.title || 'unknown');
    console.log(`[Player] Track end in guild ${guildId}: reason=${data.reason}, track="${trackLabel}"`);
    if (data.reason === 'replaced') return;

    const queue = this.getQueue(guildId);
    const attempt = this.eventAttempt(guildId, data.track);
    if (!attempt || !this.isCurrentAttempt(guildId, attempt)) {
      console.warn(`[Player] Ignoring stale track end (${data.reason}) in guild ${guildId}`);
      return;
    }

    if (data.reason === 'loadFailed' || data.reason === 'cleanup') {
      if (attempt.stream) {
        this.failStream(guildId, player, attempt, attempt.stream);
      } else {
        await this.recoverPlayback(guildId, player, attempt, data.reason);
      }
      return;
    }

    if (data.reason === 'stopped') {
      clearTimeout(attempt.stream?.timer);
      attempt.settle(false);
      if (this.playbackAttempts.get(guildId) === attempt) {
        this.playbackAttempts.delete(guildId);
      }
      if (queue.current) {
        queue.current = null;
        await this.publishState(guildId);
      }
      return;
    }

    if (data.reason !== 'finished') return;

    clearTimeout(attempt.stream?.timer);
    attempt.settle(true);
    if (this.playbackAttempts.get(guildId) === attempt) {
      this.playbackAttempts.delete(guildId);
    }
    this.consecutivePlaybackFailures.set(guildId, 0);
    const nextTrack = queue.next();
    if (nextTrack) {
      const generation = this.nextPlaybackGeneration(guildId);
      await this.playTrackLocked(guildId, nextTrack, generation);
    } else {
      await this.publishState(guildId);
    }
  }

  private async waitForConnectedNode(timeoutMs: number): Promise<boolean> {
    if (this.shoukaku.getIdealNode()) return true;

    return new Promise((resolve) => {
      const cleanup = (connected: boolean) => {
        clearTimeout(timeout);
        this.shoukaku.off('ready', onReady);
        resolve(connected);
      };
      const onReady = () => cleanup(true);
      const timeout = setTimeout(() => cleanup(!!this.shoukaku.getIdealNode()), timeoutMs);

      this.shoukaku.once('ready', onReady);
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private nextPlaybackGeneration(guildId: string): number {
    const generation = (this.playbackGenerations.get(guildId) ?? 0) + 1;
    this.playbackGenerations.set(guildId, generation);
    return generation;
  }

  private isCurrentAttempt(guildId: string, attempt: PlaybackAttempt): boolean {
    return this.playbackAttempts.get(guildId) === attempt
      && this.playbackGenerations.get(guildId) === attempt.generation;
  }

  private invalidatePlayback(guildId: string): void {
    this.nextPlaybackGeneration(guildId);
    const existing = this.playbackAttempts.get(guildId);
    if (existing) {
      clearTimeout(existing.stream?.timer);
      existing.settle(false);
      this.playbackAttempts.delete(guildId);
    }
    this.seekGuards.delete(guildId);
  }

  private runGuildOperation<T>(guildId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.guildOperations.get(guildId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const tail = result.then(() => undefined, () => undefined);
    this.guildOperations.set(guildId, tail);
    void tail.then(() => {
      if (this.guildOperations.get(guildId) === tail) {
        this.guildOperations.delete(guildId);
      }
    });
    return result;
  }

  getQueue(guildId: string): QueueManager {
    if (!this.queues.has(guildId)) {
      this.queues.set(guildId, new QueueManager());
    }
    return this.queues.get(guildId)!;
  }

  private getQueueStateKey(guildId: string): string {
    return `queue:${guildId}`;
  }

  private isQueueSnapshot(value: unknown): value is QueueSnapshot {
    if (!value || typeof value !== 'object') return false;
    const snapshot = value as Partial<QueueSnapshot>;
    return snapshot.version === 1
      && Array.isArray(snapshot.tracks)
      && Array.isArray(snapshot.history)
      && (snapshot.current === null || typeof snapshot.current === 'object')
      && ['off', 'track', 'queue'].includes(snapshot.loopMode as string)
      && typeof snapshot.volume === 'number';
  }

  async restoreQueues(guildIds: Iterable<string>): Promise<void> {
    for (const guildId of guildIds) {
      try {
        const cached = await this.redis.get(this.getQueueStateKey(guildId));
        if (!cached) continue;

        const snapshot = JSON.parse(cached) as unknown;
        if (!this.isQueueSnapshot(snapshot)) {
          console.warn(`[Queue] Ignoring invalid cached queue for guild ${guildId}`);
          continue;
        }

        const queue = QueueManager.fromSnapshot(snapshot);
        this.queues.set(guildId, queue);
        await this.publishState(guildId);
        console.log(`[Queue] Restored ${queue.length} queued track(s) for guild ${guildId}`);
      } catch (error) {
        console.error(`[Queue] Failed to restore queue for guild ${guildId}:`, error);
      }
    }
  }

  private async persistQueue(guildId: string): Promise<void> {
    const queue = this.getQueue(guildId);
    if (!queue.current && queue.tracks.length === 0 && queue.history.length === 0) {
      await this.redis.del(this.getQueueStateKey(guildId));
      return;
    }

    await this.redis.set(
      this.getQueueStateKey(guildId),
      JSON.stringify(queue.toSnapshot()),
      QUEUE_STATE_TTL_SECONDS
    );
  }

  async joinChannel(guildId: string, channelId: string): Promise<Player> {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new Error('The bot is not in this Discord server');

    const voiceChannel = guild.channels.cache.get(channelId);
    if (voiceChannel && voiceChannel.isVoiceBased()) {
      const botMember = guild.members.me ?? (await guild.members.fetch(this.client.user!.id).catch(() => null));
      if (botMember) {
        const perms = voiceChannel.permissionsFor(botMember);
        if (!perms?.has('ViewChannel')) {
          throw new Error(`The bot cannot view voice channel "${voiceChannel.name}". Grant "View Channel" or Administrator to the bot in Discord.`);
        }
        if (!perms?.has('Connect')) {
          throw new Error(`The bot cannot connect to voice channel "${voiceChannel.name}". Grant "Connect" or Administrator to the bot in Discord.`);
        }
      }
    }

    let player = this.shoukaku.players.get(guildId);
    if (player) {
      const activeChannelId = this.shoukaku.connections.get(guildId)?.channelId;
      if (activeChannelId && activeChannelId !== channelId) {
        throw new Error('The bot is already active in another voice channel');
      }
      await player.setGlobalVolume(this.getQueue(guildId).volume);
      return player;
    }

    await this.connectLavalink();

    const node = this.shoukaku.options.nodeResolver(this.shoukaku.nodes);
    if (!node) throw new Error('No Lavalink nodes available');

    const shardId = guild.shardId ?? 0;

    player = await this.shoukaku.joinVoiceChannel({
      guildId,
      channelId,
      shardId,
      deaf: true,
    });

    // Set up event handlers
    player.on('start', async (data) => {
      const attempt = this.eventAttempt(guildId, data.track);
      if (!attempt) return;

      await this.confirmStream(guildId, attempt);
      await this.publishState(guildId);
    });

    let lastUpdatePublish = 0;
    player.on('update', async () => {
      const guard = this.seekGuards.get(guildId);
      if (guard) {
        if (Date.now() < guard.expiresAt) {
          if (Math.abs((player.position || 0) - guard.targetMs) > 2500) {
            player.position = guard.targetMs;
            return;
          }
          this.seekGuards.delete(guildId);
        } else {
          this.seekGuards.delete(guildId);
        }
      }

      const now = Date.now();
      if (now - lastUpdatePublish >= 1000) {
        lastUpdatePublish = now;
        await this.publishState(guildId);
      }
    });

    player.on('end', (data) => {
      void this.runGuildOperation(guildId, () => this.handleTrackEnd(guildId, player, data)).catch((error) => {
        console.error(`[Player] Failed to handle track end in guild ${guildId}:`, error);
      });
    });

    player.on('stuck', (data) => {
      const nodeName = player.node.name;
      console.warn(`[Player] Track stuck on node ${nodeName} in guild ${guildId}`);
      const attempt = this.eventAttempt(guildId, data.track);
      if (!attempt) return;
      if (attempt.stream) {
        this.failStream(guildId, player, attempt, attempt.stream);
      } else {
        void this.runGuildOperation(
          guildId,
          () => this.recoverPlayback(guildId, player, attempt, 'stuck')
        ).catch((error) => {
          console.error(`[Player] Failed to recover stuck track in guild ${guildId}:`, error);
        });
      }
    });

    player.on('exception', (error: PlaybackException) => {
      const nodeName = player.node.name;
      const exceptionMessage = error.exception?.message || error.message || '';
      console.error(`[Player] Exception on node ${nodeName} in guild ${guildId}:`, error);

      if (
        exceptionMessage.includes('All clients failed') ||
        exceptionMessage.includes('bot') ||
        exceptionMessage.includes('403') ||
        exceptionMessage.includes('requires login') ||
        exceptionMessage.includes('Sign in')
      ) {
        this.markYouTubeBlocked(exceptionMessage);
      }

      const attempt = this.eventAttempt(guildId, error.track);
      if (!attempt) return;
      if (attempt.stream) {
        this.failStream(guildId, player, attempt, attempt.stream);
      } else {
        void this.runGuildOperation(
          guildId,
          () => this.recoverPlayback(guildId, player, attempt, exceptionMessage)
        ).catch((recoveryError) => {
          console.error(`[Player] Failed to recover playback in guild ${guildId}:`, recoveryError);
        });
      }
    });

    player.on('closed', (data) => {
      console.warn(
        `[Player] Voice WebSocket closed in guild ${guildId}: code=${data.code} byRemote=${data.byRemote} reason=${data.reason}`
      );
      if (data.code === 4014) {
        void this.runGuildOperation(guildId, async () => {
          const queue = this.getQueue(guildId);
          this.invalidatePlayback(guildId);
          if (queue.current) {
            queue.current = null;
            await this.publishState(guildId);
          }
        }).catch((error) => {
          console.error(`[Player] Failed to clean up state after voice disconnect in guild ${guildId}:`, error);
        });
      }
    });

    await player.setGlobalVolume(this.getQueue(guildId).volume);
    return player;
  }

  private extractSearchTracks(result: LavalinkResponse | undefined): Track[] {
    if (!result || result.loadType === LoadType.EMPTY || result.loadType === LoadType.ERROR) return [];
    if (result.loadType === LoadType.SEARCH) return result.data;
    if (result.loadType === LoadType.TRACK) return [result.data];
    if (result.loadType === LoadType.PLAYLIST) return result.data.tracks;
    return [];
  }

  private mergeYouTubeSearchResults(query: string, ytmTracks: Track[], ytTracks: Track[]): Track[] {
    const tokens = query
      .toLowerCase()
      .split(/\s+/)
      .map((token) => token.replace(/[^\p{L}\p{N}]+/gu, ''))
      .filter((token) => token.length >= 2);

    const scoreTrack = (track: Track, rankIndex: number, isYtm: boolean): number => {
      const title = (track.info?.title || '').toLowerCase();
      const author = (track.info?.author || '').toLowerCase();
      const combined = `${title} ${author}`;
      let score = 0;

      if (tokens.length > 0) {
        let matched = 0;
        for (const token of tokens) {
          if (combined.includes(token)) matched++;
        }
        score += (matched / tokens.length) * 100;
        if (title.includes(query.toLowerCase())) score += 25;
      }

      // Preserve search rank relevance and prefer official YTM audio on close ties.
      score += Math.max(0, 15 - rankIndex * 1.2);
      if (isYtm) score += 6;
      return score;
    };

    const byKey = new Map<string, { track: Track; score: number }>();
    const addList = (tracks: Track[], isYtm: boolean) => {
      tracks.forEach((track, idx) => {
        const key = track.info?.identifier || track.info?.uri || `${track.info?.title}:${track.info?.author}`;
        const score = scoreTrack(track, idx, isYtm);
        const existing = byKey.get(key);
        if (!existing || score > existing.score) {
          byKey.set(key, { track, score });
        }
      });
    };

    addList(ytmTracks, true);
    addList(ytTracks, false);

    return [...byKey.values()]
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.track);
  }

  async search(query: string, source: string = 'ytmsearch'): Promise<LavalinkResponse | undefined> {
    await this.connectLavalink();

    const trimmed = query.trim();
    const hasSearchPrefix = /^(ytmsearch|ytsearch|scsearch|bcsearch|spsearch|ymsearch):/i.test(trimmed);
    const isPlainTextQuery = !/^https?:\/\//i.test(trimmed) && !hasSearchPrefix;
    if (isPlainTextQuery && source === 'ytmsearch') {
      const [ytmRes, ytRes] = await Promise.allSettled([
        this.resolveWithFallback(`ytmsearch:${trimmed}`),
        this.resolveWithFallback(`ytsearch:${trimmed}`),
      ]);

      const ytmTracks = ytmRes.status === 'fulfilled' ? this.extractSearchTracks(ytmRes.value) : [];
      const ytTracks = ytRes.status === 'fulfilled' ? this.extractSearchTracks(ytRes.value) : [];
      const merged = this.mergeYouTubeSearchResults(trimmed, ytmTracks, ytTracks);

      if (merged.length > 0) {
        return {
          loadType: LoadType.SEARCH,
          data: merged,
        } as LavalinkResponse;
      }

      console.log(`[Search] YouTube queries for "${trimmed}" returned no tracks; falling back to scsearch:${trimmed}`);
      return this.resolveWithFallback(`scsearch:${trimmed}`);
    }

    const searchQuery = isPlainTextQuery ? `${source}:${trimmed}` : trimmed;
    const result = await this.resolveWithFallback(searchQuery);
    if (result && result.loadType !== LoadType.EMPTY && result.loadType !== LoadType.ERROR) {
      return result;
    }

    // If initial search returned no results or failed, and it wasn't scsearch, try scsearch:
    if (isPlainTextQuery && source !== 'scsearch') {
      console.log(`[Search] Query "${searchQuery}" returned no tracks; falling back to scsearch:${trimmed}`);
      return this.resolveWithFallback(`scsearch:${trimmed}`);
    }

    return result;
  }

  async playTrack(guildId: string, track: QueueTrack): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const generation = this.nextPlaybackGeneration(guildId);
      return this.playTrackLocked(guildId, track, generation);
    });
  }

  async playWebTracks(
    guildId: string,
    tracks: QueueTrack[],
    action: 'play' | 'queue',
    maxQueueSize?: number
  ): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      if (tracks.length === 0) return false;
      const queue = this.getQueue(guildId);
      queue.maxSize = maxQueueSize ? Math.min(maxQueueSize, 500) : 500;

      if (action === 'queue') {
        const wasIdle = !queue.current && !this.getState(guildId).isPlaying;
        if (queue.addMany(tracks) !== tracks.length) {
          throw new Error(`Queue limit is ${queue.maxSize} tracks`);
        }
        if (!wasIdle) {
          await this.publishState(guildId);
          return true;
        }

        const first = queue.next(true);
        if (!first) return false;
        return this.playTrackLocked(guildId, first, this.nextPlaybackGeneration(guildId));
      }

      const [first, ...remaining] = tracks;
      // If playing a single track while something is already playing or queued,
      // change to play this track immediately without destroying the existing queue!
      if (tracks.length === 1 && (queue.current || queue.tracks.length > 0)) {
        const existingIdx = queue.tracks.findIndex(
          (t) => (t.url && t.url === first.url) || (t.identifier && t.identifier === first.identifier)
        );
        if (existingIdx !== -1) {
          queue.tracks.splice(existingIdx, 1);
        }
        return this.playTrackLocked(guildId, first, this.nextPlaybackGeneration(guildId));
      }

      if (remaining.length > queue.maxSize) {
        throw new Error(`Queue limit is ${queue.maxSize} tracks`);
      }
      queue.clear();
      queue.addMany(remaining);
      return this.playTrackLocked(guildId, first, this.nextPlaybackGeneration(guildId));
    });
  }

  private async playTrackLocked(
    guildId: string,
    track: QueueTrack,
    generation: number
  ): Promise<boolean> {
    const queue = this.getQueue(guildId);
    if (queue.current && queue.current !== track) {
      queue.history.push(queue.current);
      if (queue.history.length > 100) queue.history.shift();
    }
    queue.current = track;

    const player = this.shoukaku.players.get(guildId);
    if (!player) {
      // If there's no player, we can't play the track.
      // Revert the current track to be the first in queue so it's not lost.
      if (queue.current === track) {
        queue.current = null;
        queue.addNext(track);
      }
      await this.publishState(guildId);
      return false;
    }

    await this.connectLavalink();

    const previousAttempt = this.playbackAttempts.get(guildId);
    if (previousAttempt) {
      clearTimeout(previousAttempt.stream?.timer);
      previousAttempt.settle(false);
    }

    let settle!: (started: boolean) => void;
    const ready = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const attempt: PlaybackAttempt = {
      track,
      generation,
      triedNodes: new Set(),
      triedTracks: new Set(),
      triedQueries: new Set(),
      deadline: Date.now() + PLAYBACK_RECOVERY_BUDGET_MS,
      announced: false,
      ready,
      settle,
    };
    this.playbackAttempts.set(guildId, attempt);

    const started = await this.startTrackOnAvailableNode(
      guildId,
      player,
      attempt,
      this.getPlaybackNodes(player)
    );
    if (!started) {
      return this.advanceAfterPlaybackFailure(guildId, attempt);
    }
    return true;
  }

  async skip(guildId: string): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const queue = this.getQueue(guildId);
      if (!queue.current && queue.tracks.length === 0) return false;

      this.invalidatePlayback(guildId);
      const next = queue.next(true);
      if (!next) {
        await this.stopLocked(guildId);
        return true;
      }
      return this.playTrackLocked(guildId, next, this.nextPlaybackGeneration(guildId));
    });
  }

  async playPrevious(guildId: string): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const queue = this.getQueue(guildId);
      const player = this.shoukaku.players.get(guildId);

      if (!queue.current && queue.history.length === 0) return false;

      // If track has been playing for > 3 seconds, standard music player behavior is to restart it
      if (player && (player.position > 3000 || queue.history.length === 0)) {
        if (queue.current) {
          return this.seekPlayerLocked(guildId, 0);
        }
      }

      if (queue.history.length > 0) {
        this.invalidatePlayback(guildId);
        const previous = queue.previous();
        if (previous) {
          return this.playTrackLocked(guildId, previous, this.nextPlaybackGeneration(guildId));
        }
      }

      if (queue.current) {
        return this.seekPlayerLocked(guildId, 0);
      }

      return false;
    });
  }

  async jumpTo(guildId: string, index: number, expectedId?: string): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const queue = this.getQueue(guildId);
      const track = queue.jump(index, expectedId);
      if (!track) return false;
      this.invalidatePlayback(guildId);
      return this.playTrackLocked(guildId, track, this.nextPlaybackGeneration(guildId));
    });
  }

  async setLoopMode(guildId: string, mode: 'off' | 'track' | 'queue'): Promise<void> {
    await this.runGuildOperation(guildId, async () => {
      this.getQueue(guildId).loopMode = mode;
      await this.publishState(guildId);
    });
  }

  async shuffleQueue(guildId: string): Promise<void> {
    await this.runGuildOperation(guildId, async () => {
      this.getQueue(guildId).shuffle();
      await this.publishState(guildId);
    });
  }

  async clearQueue(guildId: string): Promise<void> {
    await this.runGuildOperation(guildId, async () => {
      this.getQueue(guildId).clear();
      await this.publishState(guildId);
    });
  }

  async removeQueuedTrack(guildId: string, index: number, expectedId?: string): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const removed = this.getQueue(guildId).remove(index, expectedId);
      if (!removed) return false;
      await this.publishState(guildId);
      return true;
    });
  }

  async moveQueuedTrack(guildId: string, from: number, to: number, sourceId?: string, targetId?: string): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const moved = this.getQueue(guildId).move(from, to, sourceId, targetId);
      if (!moved) return false;
      await this.publishState(guildId);
      return true;
    });
  }

  async stop(guildId: string): Promise<void> {
    await this.runGuildOperation(guildId, () => this.stopLocked(guildId));
  }

  private async stopLocked(guildId: string): Promise<void> {
    this.invalidatePlayback(guildId);
    this.consecutivePlaybackFailures.delete(guildId);
    this.getQueue(guildId).reset();

    const player = this.shoukaku.players.get(guildId);
    if (player) await player.stopTrack();
    await this.publishState(guildId);
  }

  async disconnect(guildId: string): Promise<void> {
    await this.stop(guildId);
    await this.shoukaku.leaveVoiceChannel(guildId);
    this.queues.delete(guildId);
    this.seekGuards.delete(guildId);
  }

  async setVolume(guildId: string, volume: number): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const player = this.shoukaku.players.get(guildId);
      if (!player) return false;
      const wasPaused = player.paused;
      await player.setGlobalVolume(volume);
      // Shoukaku's update({ volume }) clears player.paused unless noReplace=true; preserve pause state.
      if (wasPaused) {
        player.paused = true;
      }
      const queue = this.getQueue(guildId);
      queue.volume = volume;
      await this.publishState(guildId);
      return true;
    });
  }

  private async seekPlayerLocked(guildId: string, positionMs: number): Promise<boolean> {
    const player = this.shoukaku.players.get(guildId);
    const queue = this.getQueue(guildId);
    if (!player || !queue.current) return false;

    const wasPaused = player.paused;
    const duration = queue.current.duration || positionMs;
    const targetMs = Math.max(0, Math.min(positionMs, duration));
    this.seekGuards.set(guildId, { targetMs, expiresAt: Date.now() + 1800 });
    player.position = targetMs;
    await player.seekTo(targetMs);
    // Shoukaku's update({ position }) clears player.paused unless noReplace=true; preserve pause state.
    if (wasPaused) {
      player.paused = true;
    }
    await this.publishState(guildId);
    return true;
  }

  async seek(guildId: string, positionMs: number): Promise<boolean> {
    return this.runGuildOperation(guildId, () => this.seekPlayerLocked(guildId, positionMs));
  }

  async pause(guildId: string): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const player = this.shoukaku.players.get(guildId);
      if (!player || !this.getQueue(guildId).current) return false;
      await player.setPaused(true);
      await this.publishState(guildId);
      return true;
    });
  }

  async resume(guildId: string): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const player = this.shoukaku.players.get(guildId);
      if (!player || !this.getQueue(guildId).current) return false;
      await player.setPaused(false);
      await this.publishState(guildId);
      return true;
    });
  }

  getState(guildId: string): GuildPlayerState {
    const queue = this.getQueue(guildId);
    const player = this.shoukaku.players.get(guildId);

    return {
      guildId,
      isPlaying: player ? !player.paused && queue.current !== null : false,
      isPaused: player?.paused || false,
      currentTrack: queue.current,
      positionMs: player?.position || 0,
      volume: queue.volume,
      loopMode: queue.loopMode,
      queue: queue.tracks,
    };
  }

  async publishState(guildId: string): Promise<void> {
    const state = this.getState(guildId);
    const serialized = JSON.stringify(state);
    try {
      await Promise.all([
        this.persistQueue(guildId),
        this.redis.publish(`player:${guildId}`, serialized),
        this.redis.set(`player_state:${guildId}`, serialized, 3600),
      ]);
    } catch (e) {
      console.error('[Redis] Failed to publish state:', e);
    }
  }
}
