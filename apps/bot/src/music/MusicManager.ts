/**
 * Music Manager — manages per-guild players and Shoukaku integration
 */

import { randomUUID } from 'node:crypto';
import { Client } from 'discord.js';
import { Shoukaku, Connectors, Constants, Player, LoadType, type FilterOptions, type LavalinkResponse, type Node, type NodeOption, type Track, type TrackEndEvent, type TrackExceptionEvent } from 'shoukaku';
import { config } from '../config';
import { QueueManager, QueueSnapshot } from './QueueManager';
import { NodeRouter, isYouTubeIpBlockError } from './NodeRouter';
import { FilterPreset, QueueTrack, GuildPlayerState } from '../types';
import { RedisService } from '../services/RedisService';
import { AudioCacheService, isPrivateOrLocalHostname } from '../services/AudioCacheService';
import { AudioRelayService, extractYouTubeVideoId } from '../services/AudioRelayService';
import { getArtworkUrl } from '../utils/helpers';

const FILTER_PRESETS: Record<FilterPreset, FilterOptions | null> = {
  off: null,
  bassboost: {
    equalizer: [
      { band: 0, gain: 0.25 },
      { band: 1, gain: 0.2 },
      { band: 2, gain: 0.12 },
      { band: 3, gain: 0.05 },
    ],
  },
  nightcore: { timescale: { speed: 1.2, pitch: 1.2, rate: 1.0 } },
  vaporwave: { timescale: { speed: 0.85, pitch: 0.85, rate: 1.0 } },
  '8d': { rotation: { rotationHz: 0.2 } },
  karaoke: { karaoke: { level: 1.0, monoLevel: 1.0, filterBand: 220, filterWidth: 100 } },
  lofi: { lowPass: { smoothing: 20 } },
};

const QUEUE_STATE_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_CONSECUTIVE_PLAYBACK_FAILURES = 10;
const STREAM_START_TIMEOUT_MS = 12_000;
const PLAYBACK_RECOVERY_BUDGET_MS = 55_000;
const PRELOAD_QUEUE_AHEAD = 15;
const PRELOAD_CONCURRENCY = 1;
const PRELOAD_START_DELAY_MS = 1200;
const PRELOAD_CACHE_TTL_MS = 60 * 60 * 1000;
const PRELOAD_FAILURE_COOLDOWN_MS = 60 * 1000;
const PLAYBACK_AUDIO_CACHE_WAIT_MS = 45_000;
const FAST_AUDIO_CACHE_WAIT_MS = 5000;
const MAX_IMMEDIATE_CACHE_DURATION_MS = 15 * 60 * 1000;
const SAFE_SEARCH_PREFIX_RE = /^(ytmsearch|ytsearch|scsearch|bcsearch|spsearch|ymsearch):/i;

function isSafeExternalUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    return !isPrivateOrLocalHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function isUnsafeLocalIdentifier(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.includes('..') ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    /^(file|local):/i.test(trimmed)
  );
}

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
  localPath?: string;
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
  public nodeRouter: NodeRouter;
  public queues: Map<string, QueueManager> = new Map();
  private client: Client;
  private redis: RedisService;
  private nodes: NodeOption[];
  private pendingNodeForJoin: string | null = null;
  private trackStartRequestedAt = new Map<string, number>();
  private sessionOwners = new Map<string, string>();
  private emptyChannelStandby = new Map<
    string,
    { trackStartedAt: number; trackStartPositionMs: number; timer: NodeJS.Timeout | null }
  >();
  private pendingResumeSeekMs = new Map<string, number>();
  private connectPromise: Promise<void> | null = null;
  private nodeReconnectTimers = new Map<string, NodeJS.Timeout>();
  private guildRegionHints = new Map<string, string>();
  private autocompleteCache = new Map<string, { expiresAt: number; tracks: Track[] }>();
  private autocompleteInFlight = new Map<string, Promise<Track[]>>();
  private playbackAttempts = new Map<string, PlaybackAttempt>();
  private consecutivePlaybackFailures = new Map<string, number>();
  private playbackGenerations = new Map<string, number>();
  private guildOperations = new Map<string, Promise<void>>();
  private seekGuards = new Map<string, { targetMs: number; expiresAt: number }>();
  private preloadPromises = new Map<string, Promise<void>>();
  private preloadDelayTimers = new Map<string, NodeJS.Timeout>();
  private preloadDirty = new Set<string>();
  private preloadCooldownUntil = new WeakMap<QueueTrack, number>();
  private preloadingTracks = new WeakSet<QueueTrack>();
  private preloadedLocalAudio = new WeakMap<
    QueueTrack,
    { path: string; encoded: string; cachedAt: number; maxDurationMs?: number }
  >();
  private readonly audioCache: AudioCacheService;
  private readonly audioRelay: AudioRelayService;
  private youtubeBlockedUntil: number = 0;
  private trackAnnounceHandler?: (guildId: string, track: QueueTrack) => Promise<void> | void;
  private stateChangeHandler?: (guildId: string, state: GuildPlayerState) => Promise<void> | void;
  private leavingVoiceGuilds = new Set<string>();
  private bufferingProgress = new Map<string, number>();

  public isLeavingVoice(guildId: string): boolean {
    return this.leavingVoiceGuilds.has(guildId);
  }

  public setTrackAnnounceHandler(handler: (guildId: string, track: QueueTrack) => Promise<void> | void): void {
    this.trackAnnounceHandler = handler;
  }

  public setStateChangeHandler(handler: (guildId: string, state: GuildPlayerState) => Promise<void> | void): void {
    this.stateChangeHandler = handler;
  }

  public isYouTubeBlocked(): boolean {
    if (this.nodes.length > 1) {
      const connected = this.getConnectedNodes();
      if (connected.length === 0) return Date.now() < this.youtubeBlockedUntil;
      return connected.every((n) => this.nodeRouter.isNodeYouTubeBlocked(n.name));
    }
    return Date.now() < this.youtubeBlockedUntil;
  }

  public markYouTubeBlocked(reason?: string, nodeName?: string): void {
    const durationMs = 15 * 60 * 1000; // 15 minutes
    if (nodeName) {
      this.nodeRouter.markYouTubeBlocked(nodeName, durationMs);
      console.warn(`[Player] YouTube marked as blocked on node ${nodeName} for 15 minutes (${reason ?? 'bot mitigations'})`);
    }
    if (!nodeName || this.nodes.length <= 1) {
      this.youtubeBlockedUntil = Date.now() + durationMs;
      console.warn(`[Player] YouTube marked as blocked for next 15 minutes (${reason ?? 'bot mitigations'})`);
    }
  }

  private getGuildRegionHint(guildId: string): string | null {
    const webHint = this.guildRegionHints.get(guildId);
    if (webHint) return webHint;

    const guild = this.client?.guilds?.cache?.get?.(guildId);
    const channel = guild?.members?.me?.voice?.channel;
    if (channel && 'rtcRegion' in channel && channel.rtcRegion) {
      return channel.rtcRegion;
    }

    const endpoint = this.shoukaku?.connections?.get?.(guildId)?.serverUpdate?.endpoint;
    if (endpoint) {
      return endpoint;
    }
    return null;
  }

  private async refreshGuildRegionHint(guildId: string): Promise<void> {
    try {
      const hint = await this.redis.get(`beehive:guild:${guildId}:region_hint`);
      if (hint && hint.trim()) {
        this.guildRegionHints.set(guildId, hint.trim());
      }
    } catch {
      // Non-fatal Redis lookup
    }
  }

  private async refreshGuildNodeOverride(guildId: string): Promise<void> {
    try {
      const raw = await this.redis.get(`beehive:guild:${guildId}:node_override`);
      const trimmed = raw?.trim() || null;
      this.nodeRouter.setGuildOverride(guildId, trimmed);
    } catch {
      // Non-fatal Redis lookup
    }
  }

  constructor(client: Client, redis: RedisService, options?: { audioCache?: AudioCacheService }) {
    this.client = client;
    this.redis = redis;
    this.audioCache = options?.audioCache ?? new AudioCacheService({
      cacheDir: config.audioCacheDir,
      maxFiles: config.audioCacheMaxFiles,
      maxBytes: config.audioCacheMaxBytes,
    });
    this.audioRelay = new AudioRelayService(config.lavalinkNodes, config.nodeAgentToken);

    this.nodeRouter = new NodeRouter(config.lavalinkNodes, config.nodeAgentToken);
    this.nodes = this.nodeRouter.getShoukakuNodes();
    this.nodeRouter.setPublishCallback(async (snapshot, assignments) => {
      const liveAssignments: Record<string, string> = { ...assignments };
      const livePlayingByNode = new Map<string, number>();

      for (const [guildId, player] of this.shoukaku.players.entries()) {
        const nodeName = player.node?.name;
        if (!nodeName) continue;
        liveAssignments[guildId] = nodeName;
        this.nodeRouter.assignGuild(guildId, nodeName);
        if (player.track && !player.paused) {
          livePlayingByNode.set(nodeName, (livePlayingByNode.get(nodeName) ?? 0) + 1);
        }
      }

      const syncedSnapshot = snapshot.map((node) => ({
        ...node,
        active_players: Math.max(node.active_players, livePlayingByNode.get(node.name) ?? 0),
      }));

      await this.redis.set(
        'beehive:cluster:nodes',
        JSON.stringify({ updated_at: Math.floor(Date.now() / 1000), nodes: syncedSnapshot, assignments: liveAssignments }),
        20
      );
    });

    this.shoukaku = new Shoukaku(new Connectors.DiscordJS(client), [], {
      moveOnDisconnect: true,
      resume: true,
      resumeTimeout: 30,
      reconnectTries: 10,
      // Shoukaku expects seconds here (it multiplies this value by 1000).
      reconnectInterval: 5,
      restTimeout: 10,
      nodeResolver: (nodes) => {
        const connected = this.getConnectedNodes(nodes);
        if (this.pendingNodeForJoin) {
          const preferred = connected.find((n) => n.name === this.pendingNodeForJoin);
          if (preferred) return preferred;
        }
        return connected[0];
      }
    });

    this.shoukaku.on('ready', (name) => {
      this.clearNodeReconnectTimer(name);
      this.nodeRouter.setConnected(name, true);
      console.log(`[Lavalink] Node ${name} connected`);
      for (const guildId of this.queues.keys()) {
        this.scheduleQueuePreload(guildId);
      }
    });
    this.shoukaku.on('error', (name, error) => console.error(`[Lavalink] Node ${name} error:`, error));
    this.shoukaku.on('close', (name, code, reason) => {
      this.nodeRouter.setConnected(name, false);
      console.warn(`[Lavalink] Node ${name} closed (${code}): ${reason}`);
    });
    this.shoukaku.on('raw', (name, raw) => {
      if (typeof raw !== 'object' || raw === null) return;
      const payload = raw as {
        op?: string;
        players?: number;
        playingPlayers?: number;
        cpu?: { lavalinkLoad?: number; systemLoad?: number };
        frameStats?: { sent?: number; deficit?: number; nulled?: number } | null;
      };
      if (payload.op === 'stats') {
        this.nodeRouter.updateLavalinkStats(name, payload);
        if (payload.frameStats && ((payload.frameStats.deficit ?? 0) > 0 || (payload.frameStats.nulled ?? 0) > 0)) {
          console.warn(
            `[Lavalink] Node ${name} frameStats: sent=${payload.frameStats.sent ?? 0} nulled=${payload.frameStats.nulled ?? 0} deficit=${payload.frameStats.deficit ?? 0}`
          );
        }
      }
    });

    if (config.lavalinkNodes.some((n) => Boolean(n.agentUrl))) {
      this.nodeRouter.startPolling(5000);
    }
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

    // Prefer the residential node first for YouTube metadata lookups (small JSON)
    // to avoid retrying blocked datacenter endpoints; audio still streams via VPS SSD cache.
    const isYouTubeLookup = /^(ytmsearch|ytsearch):/i.test(identifier) || /youtu(\.be|be\.com)/i.test(identifier);
    const orderedNodes = isYouTubeLookup
      ? [
          ...nodes.filter((n) => this.audioRelay.isResidentialNode(n.name)),
          ...nodes.filter((n) => !this.audioRelay.isResidentialNode(n.name)),
        ]
      : nodes;

    for (const node of orderedNodes) {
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
    if (track.url && isSafeExternalUrl(track.url)) {
      return track.url;
    }
    if (track.source === 'youtube' && track.identifier && /^[a-zA-Z0-9_-]{11}$/.test(track.identifier)) {
      return `https://www.youtube.com/watch?v=${track.identifier}`;
    }
    if (track.identifier && isSafeExternalUrl(track.identifier)) {
      return track.identifier;
    }
    if (track.url && !isUnsafeLocalIdentifier(track.url) && isSafeExternalUrl(track.url)) return track.url;
    return null;
  }

  private isMetadataPreloadFresh(track: QueueTrack): boolean {
    if (!track.encoded || !track.preloadedAt) return false;
    if (Date.now() - track.preloadedAt >= PRELOAD_CACHE_TTL_MS) return false;
    if ((track.preloadedMaxDurationMs ?? undefined) !== track.maxDurationMs) return false;
    return !track.maxDurationMs || (track.duration > 0 && track.duration <= track.maxDurationMs);
  }

  private isPreloadFresh(track: QueueTrack): boolean {
    if (!this.isMetadataPreloadFresh(track)) return false;
    if (!this.audioCache.isEnabled()) return true;
    const localEntry = this.preloadedLocalAudio.get(track);
    if (!localEntry) return false;
    if (Date.now() - localEntry.cachedAt >= PRELOAD_CACHE_TTL_MS) return false;
    if ((localEntry.maxDurationMs ?? undefined) !== track.maxDurationMs) return false;
    return this.audioCache.hasFile(localEntry.path);
  }

  private buildCandidateIdentifiers(track: QueueTrack): { candidateIdentifiers: string[]; directIdentifier: string | null } {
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
    if (
      !directIdentifier &&
      track.identifier &&
      track.identifier !== cleanTitle &&
      !isUnsafeLocalIdentifier(track.identifier) &&
      !/[/\\]/.test(track.identifier)
    ) {
      addCandidate(track.identifier);
    }

    return { candidateIdentifiers, directIdentifier };
  }

  private async resolveAndApplyTrack(
    node: Node,
    track: QueueTrack,
    options: { deadline: number; suppressPolicyThrow?: boolean }
  ): Promise<string | null> {
    const { candidateIdentifiers, directIdentifier } = this.buildCandidateIdentifiers(track);

    for (const identifier of candidateIdentifiers) {
      if (Date.now() >= options.deadline) return null;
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
            if (options.suppressPolicyThrow) {
              return null;
            }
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
          track.preloadedAt = Date.now();
          track.preloadedMaxDurationMs = track.maxDurationMs;
          return resolvedTrack.encoded;
        }

        if (!options.suppressPolicyThrow) {
          console.warn(`[Player] Node ${node.name} query "${identifier}" returned no tracks; trying next candidate`);
        }
      } catch (error) {
        if (error instanceof PlaybackPolicyError) throw error;
        if (!options.suppressPolicyThrow) {
          console.warn(`[Player] Node ${node.name} failed to resolve query "${identifier}":`, error);
        }
      }
    }

    // Encoded tracks are useful for sources that do not expose a resolvable URI.
    return track.maxDurationMs ? null : track.encoded ?? null;
  }

  private async resolveLocalCacheOnNode(
    node: Node,
    track: QueueTrack,
    cachedPath: string,
    skipLocalFsCheck = false
  ): Promise<string | null> {
    if (!skipLocalFsCheck && !this.audioCache.hasFile(cachedPath)) return null;
    try {
      const result = await node.rest.resolve(cachedPath);
      if (result?.loadType !== LoadType.TRACK || !result.data.encoded) return null;

      if (!track.duration && result.data.info.length > 0) {
        track.duration = result.data.info.length;
      }
      if (track.maxDurationMs && track.duration > track.maxDurationMs) {
        return null;
      }

      const localEncoded = result.data.encoded;
      if (!skipLocalFsCheck) {
        this.preloadedLocalAudio.set(track, {
          path: cachedPath,
          encoded: localEncoded,
          cachedAt: Date.now(),
          maxDurationMs: track.maxDurationMs,
        });
      }
      if (!track.encoded) track.encoded = localEncoded;
      track.preloadedAt = Date.now();
      track.preloadedMaxDurationMs = track.maxDurationMs;
      return localEncoded;
    } catch (error) {
      console.warn(`[AudioCache] Failed to resolve cached file on node ${node.name}:`, error);
      return null;
    }
  }

  private hasLocalAudioReadySync(track: QueueTrack): boolean {
    if (!this.audioCache.isEnabled()) {
      return this.isMetadataPreloadFresh(track);
    }
    const localEntry = this.preloadedLocalAudio.get(track);
    if (localEntry && this.audioCache.hasFile(localEntry.path)) return true;
    return this.audioCache.findCachedFile(track) !== null;
  }

  private setBufferingProgress(guildId: string, progress: number | null): void {
    if (progress === null) {
      this.bufferingProgress.delete(guildId);
    } else {
      this.bufferingProgress.set(guildId, Math.max(0, Math.min(100, Math.round(progress))));
    }
  }

  private async resolveTrackOnNode(
    guildId: string,
    node: Node,
    attempt: PlaybackAttempt
  ): Promise<{ encoded: string; localPath?: string } | null> {
    const track = attempt.track;
    const trackKey = track.identifier ? `${track.source}:${track.identifier}` : track.encoded;
    const useRelayForNode =
      this.audioRelay.isEnabled() &&
      this.audioRelay.hasCacheAgent(node.name) &&
      this.nodeRouter.hasOnlineResidentialRelay();

    if (useRelayForNode) {
      const initialYtId = extractYouTubeVideoId(track);
      const initialRelayTag = initialYtId ? `relay:${node.name}:${initialYtId}` : null;
      if (initialYtId && initialRelayTag && !attempt.triedTracks.has(initialRelayTag)) {
        const hitPath = await this.audioRelay.checkNodeCache(node.name, initialYtId);
        if (!this.isCurrentAttempt(guildId, attempt)) return null;
        if (hitPath) {
          const localEncoded = await this.resolveLocalCacheOnNode(node, track, hitPath, true);
          if (localEncoded) {
            return { encoded: localEncoded, localPath: initialRelayTag };
          }
          await this.audioRelay.deleteNodeCache(node.name, initialYtId);
        }
      }
    }

    if (this.audioCache.isEnabled() && !useRelayForNode) {
      const localEntry = this.preloadedLocalAudio.get(track);
      if (
        localEntry &&
        this.audioCache.hasFile(localEntry.path) &&
        !attempt.triedTracks.has(`local:${localEntry.path}`) &&
        !attempt.triedTracks.has(localEntry.encoded) &&
        (!track.maxDurationMs || (track.duration > 0 && track.duration <= track.maxDurationMs))
      ) {
        return { encoded: localEntry.encoded, localPath: localEntry.path };
      }

      const diskPath = this.audioCache.findCachedFile(track);
      const durationVerified = !track.maxDurationMs || (track.duration > 0 && track.duration <= track.maxDurationMs);
      if (diskPath && durationVerified && !attempt.triedTracks.has(`local:${diskPath}`)) {
        const localEncoded = await this.resolveLocalCacheOnNode(node, track, diskPath);
        if (!this.isCurrentAttempt(guildId, attempt)) return null;
        if (localEncoded && !attempt.triedTracks.has(localEncoded)) {
          return { encoded: localEncoded, localPath: diskPath };
        }
      }
    }

    const preloadedUntried = this.isMetadataPreloadFresh(track)
      && !(trackKey && attempt.triedTracks.has(trackKey))
      && !(track.encoded && attempt.triedTracks.has(track.encoded));
    const metadataEncoded = preloadedUntried
      ? track.encoded!
      : await this.resolveAndApplyTrack(node, track, { deadline: attempt.deadline });
    if (!metadataEncoded || !this.isCurrentAttempt(guildId, attempt)) return null;

    if (useRelayForNode) {
      const ytId = extractYouTubeVideoId(track);
      const relayTag = ytId ? `relay:${node.name}:${ytId}` : null;
      const canRelay =
        ytId &&
        relayTag &&
        !attempt.triedTracks.has(relayTag) &&
        (!track.duration || track.duration <= MAX_IMMEDIATE_CACHE_DURATION_MS) &&
        Date.now() + 2000 < attempt.deadline;
      if (canRelay && ytId && relayTag) {
        attempt.triedTracks.add(relayTag);
        if (this.bufferingProgress.has(guildId)) {
          this.setBufferingProgress(guildId, 25);
          void this.publishState(guildId);
        }
        const relayedPath = await this.audioRelay.ensureCachedOnNode(node.name, ytId);
        if (!this.isCurrentAttempt(guildId, attempt)) return null;
        if (relayedPath) {
          if (this.bufferingProgress.has(guildId)) {
            this.setBufferingProgress(guildId, 95);
            void this.publishState(guildId);
          }
          const localEncoded = await this.resolveLocalCacheOnNode(node, track, relayedPath, true);
          if (!this.isCurrentAttempt(guildId, attempt)) return null;
          if (localEncoded) {
            return { encoded: localEncoded, localPath: relayTag };
          }
          await this.audioRelay.deleteNodeCache(node.name, ytId);
        }
      }
    }

    if (this.audioCache.isEnabled() && !useRelayForNode) {
      const diskPathAfterResolve = this.audioCache.findCachedFile(track);
      if (diskPathAfterResolve && !attempt.triedTracks.has(`local:${diskPathAfterResolve}`)) {
        const localEncoded = await this.resolveLocalCacheOnNode(node, track, diskPathAfterResolve);
        if (!this.isCurrentAttempt(guildId, attempt)) return null;
        if (localEncoded && !attempt.triedTracks.has(localEncoded)) {
          return { encoded: localEncoded, localPath: diskPathAfterResolve };
        }
      }

      const canWaitForCache = (!track.duration || track.duration <= MAX_IMMEDIATE_CACHE_DURATION_MS)
        && Date.now() + 1500 < attempt.deadline
        && !attempt.triedTracks.has(`local-wait:${track.identifier || track.url}`);
      if (canWaitForCache) {
        attempt.triedTracks.add(`local-wait:${track.identifier || track.url}`);
        if (this.bufferingProgress.has(guildId)) {
          this.setBufferingProgress(guildId, 10);
          void this.publishState(guildId);
        }

        let lastPercent = 10;
        let lastPublishAt = Date.now();
        const onProgress = (rawPct: number) => {
          if (!this.isCurrentAttempt(guildId, attempt) || !this.bufferingProgress.has(guildId)) return;
          const scaled = Math.max(10, Math.min(95, 10 + Math.round(rawPct * 0.85)));
          const now = Date.now();
          if (scaled - lastPercent >= 4 || (scaled > lastPercent && now - lastPublishAt >= 250)) {
            lastPercent = scaled;
            lastPublishAt = now;
            this.setBufferingProgress(guildId, scaled);
            void this.publishState(guildId);
          }
        };

        const preloadMode = this.getQueue(guildId).preloadMode;
        const cacheWaitMs = preloadMode ? PLAYBACK_AUDIO_CACHE_WAIT_MS : FAST_AUDIO_CACHE_WAIT_MS;
        const downloadedPath = await Promise.race([
          this.audioCache.ensureCached(track, preloadMode ? onProgress : undefined),
          this.sleep(cacheWaitMs).then(() => null),
        ]);
        if (!this.isCurrentAttempt(guildId, attempt)) return null;
        if (downloadedPath && !attempt.triedTracks.has(`local:${downloadedPath}`)) {
          if (this.bufferingProgress.has(guildId)) {
            this.setBufferingProgress(guildId, 98);
            void this.publishState(guildId);
          }
          const localEncoded = await this.resolveLocalCacheOnNode(node, track, downloadedPath);
          if (!this.isCurrentAttempt(guildId, attempt)) return null;
          if (localEncoded && !attempt.triedTracks.has(localEncoded)) {
            return { encoded: localEncoded, localPath: downloadedPath };
          }
        }
      }
    }

    return { encoded: metadataEncoded };
  }

  private clearPreloadDelayTimer(guildId: string): void {
    const timer = this.preloadDelayTimers.get(guildId);
    if (!timer) return;
    clearTimeout(timer);
    this.preloadDelayTimers.delete(guildId);
  }

  public scheduleQueuePreload(guildId: string, delayMs: number = 0): void {
    if (this.preloadPromises.has(guildId)) {
      this.preloadDirty.add(guildId);
      return;
    }

    if (delayMs > 0) {
      this.clearPreloadDelayTimer(guildId);
      const timer = setTimeout(() => {
        this.preloadDelayTimers.delete(guildId);
        if (this.queues.has(guildId)) {
          this.scheduleQueuePreload(guildId, 0);
        }
      }, delayMs);
      timer.unref?.();
      this.preloadDelayTimers.set(guildId, timer);
      return;
    }

    this.clearPreloadDelayTimer(guildId);
    const job = this.runQueuePreloadLoop(guildId).finally(() => {
      if (this.preloadPromises.get(guildId) === job) {
        this.preloadPromises.delete(guildId);
      }
    });
    this.preloadPromises.set(guildId, job);
  }

  public async preloadQueue(guildId: string): Promise<void> {
    this.scheduleQueuePreload(guildId);
    while (this.preloadPromises.has(guildId)) {
      await this.preloadPromises.get(guildId)?.catch(() => undefined);
    }
  }

  private async runQueuePreloadLoop(guildId: string): Promise<void> {
    try {
      do {
        this.preloadDirty.delete(guildId);
        const updated = await this.preloadNextTracks(guildId);
        if (updated && this.queues.has(guildId)) {
          await this.publishState(guildId).catch(() => undefined);
        }
      } while (this.preloadDirty.has(guildId) && this.queues.has(guildId));
    } catch (error) {
      console.warn(`[Preload] Unexpected preload loop error for guild ${guildId}:`, error);
    }
  }

  private async preloadNextTracks(guildId: string): Promise<boolean> {
    const queue = this.queues.get(guildId);
    if (!queue || queue.tracks.length === 0) return false;
    if (this.getConnectedNodes().length === 0) return false;

    const now = Date.now();
    const targets = queue.tracks
      .slice(0, PRELOAD_QUEUE_AHEAD)
      .filter((track) => {
        if (this.isPreloadFresh(track) || this.preloadingTracks.has(track)) return false;
        const cooldown = this.preloadCooldownUntil.get(track);
        return cooldown === undefined || now >= cooldown;
      });
    if (targets.length === 0) return false;

    let cursor = 0;
    let updated = false;
    let audioCachedCount = 0;
    const workerCount = Math.min(PRELOAD_CONCURRENCY, targets.length);

    const worker = async () => {
      while (cursor < targets.length) {
        const track = targets[cursor++];
        if (!track || !this.queues.has(guildId)) return;
        const connected = this.getConnectedNodes();
        const assignedName = this.nodeRouter.getAssignedNode(guildId);
        const node = (assignedName ? connected.find((n) => n.name === assignedName) : undefined) ?? connected[0];
        if (!node) return;
        if (this.isPreloadFresh(track) || this.preloadingTracks.has(track)) continue;

        this.preloadingTracks.add(track);
        try {
          let encoded: string | null = this.isMetadataPreloadFresh(track) ? track.encoded ?? null : null;
          if (!encoded) {
            encoded = await this.resolveAndApplyTrack(node, track, {
              deadline: Date.now() + 15_000,
              suppressPolicyThrow: true,
            });
            if (encoded && track.preloadedAt) updated = true;
          }

          if (!encoded || !track.preloadedAt) {
            this.preloadCooldownUntil.set(track, Date.now() + PRELOAD_FAILURE_COOLDOWN_MS);
            continue;
          }

          const useRelay =
            this.audioRelay.isEnabled() &&
            this.audioRelay.hasCacheAgent(node.name) &&
            this.nodeRouter.hasOnlineResidentialRelay();
          if (useRelay) {
            const ytId = extractYouTubeVideoId(track);
            if (ytId) {
              const relayedPath = await this.audioRelay.ensureCachedOnNode(node.name, ytId);
              const localEncoded = relayedPath
                ? await this.resolveLocalCacheOnNode(node, track, relayedPath, true)
                : null;
              if (localEncoded) {
                audioCachedCount++;
                updated = true;
              } else {
                this.preloadCooldownUntil.set(track, Date.now() + PRELOAD_FAILURE_COOLDOWN_MS);
              }
            }
          } else if (this.audioCache.isEnabled()) {
            const cachedPath = await this.audioCache.ensureCached(track);
            const activeNode = this.getConnectedNodes()[0] ?? node;
            const localEncoded = cachedPath
              ? await this.resolveLocalCacheOnNode(activeNode, track, cachedPath)
              : null;
            if (localEncoded) {
              audioCachedCount++;
              updated = true;
            } else {
              this.preloadCooldownUntil.set(track, Date.now() + PRELOAD_FAILURE_COOLDOWN_MS);
            }
          }
        } catch {
          this.preloadCooldownUntil.set(track, Date.now() + PRELOAD_FAILURE_COOLDOWN_MS);
        } finally {
          this.preloadingTracks.delete(track);
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (updated) {
      console.log(
        `[Preload] Preloaded upcoming tracks in guild ${guildId} (window=${PRELOAD_QUEUE_AHEAD}, audioCached=${audioCachedCount})`
      );
    }
    return updated;
  }

  private getPreferred24x7NodeName(guildId: string): string | null {
    const queue = this.queues.get(guildId);
    if (!queue || queue.loopMode !== 'queue') return null;
    const connected = this.getConnectedNodes();
    const dedicated = connected.find((n) => n.name === 'au-ovh');
    return dedicated ? dedicated.name : null;
  }

  private getPlaybackNodes(player: Player, excludedNodes: Set<string> = new Set()): Node[] {
    const connectedNodes = this.getConnectedNodes()
      .filter((node) => !excludedNodes.has(node.name));
    const dedicated24x7 = this.getPreferred24x7NodeName(player.guildId);
    if (dedicated24x7 && !excludedNodes.has(dedicated24x7)) {
      const dedicatedNode = connectedNodes.find((n) => n.name === dedicated24x7);
      if (dedicatedNode) {
        return [dedicatedNode, ...connectedNodes.filter((n) => n.name !== dedicated24x7)];
      }
    }
    if (this.nodes.length > 1) {
      const ranked = this.nodeRouter.rankNodes({
        regionHint: this.getGuildRegionHint(player.guildId),
        isYouTube: true,
        excludeNodes: excludedNodes,
      });
      const order = new Map(ranked.map((r, i) => [r.name, i]));
      connectedNodes.sort((a, b) => (order.get(a.name) ?? 999) - (order.get(b.name) ?? 999));

      const overrideName = this.nodeRouter.getGuildOverride(player.guildId);
      if (overrideName && !excludedNodes.has(overrideName)) {
        const overrideNode = connectedNodes.find((n) => n.name === overrideName);
        const overrideState = this.nodeRouter.getNodeState?.(overrideName);
        if (overrideNode && overrideState) {
          const check = this.nodeRouter.checkOverrideEligibility(overrideState, {
            isYouTube: true,
            excludeNodes: excludedNodes,
            currentNodeName: player.node.name,
          });
          if (check.allowed) {
            return [overrideNode, ...connectedNodes.filter((n) => n.name !== overrideName)];
          }
          console.warn(
            `[NodeRouter] Playback override ${overrideName} bypassed for guild ${player.guildId} (${check.reason})`
          );
        }
      }
    }
    const currentNode = connectedNodes.find((node) => node.name === player.node.name);

    return currentNode && !this.nodeRouter.isNodeYouTubeBlocked(currentNode.name)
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
      this.nodeRouter.assignGuild(guildId, targetNode.name);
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
      let resolved: { encoded: string; localPath?: string } | null;
      try {
        resolved = await this.resolveTrackOnNode(guildId, node, attempt);
      } catch (error) {
        if (error instanceof PlaybackPolicyError) {
          await this.advanceAfterPlaybackFailure(guildId, attempt);
        }
        throw error;
      }
      if (!this.isCurrentAttempt(guildId, attempt)) return false;
      if (!resolved) continue;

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

        await this.submitStream(guildId, player, attempt, resolved.encoded, resolved.localPath);
        if (!this.isCurrentAttempt(guildId, attempt)) return false;
        this.nodeRouter.assignGuild(guildId, player.node?.name ?? node.name);
        this.setBufferingProgress(guildId, null);
        console.log(`[Player] Sent ${attempt.track.title} to node ${node.name} in guild ${guildId}`);
        await this.publishState(guildId);
        return true;
      } catch (error) {
        console.warn(`[Player] Node ${node.name} rejected ${attempt.track.title}:`, error);
      }
    }

    return false;
  }

  private releaseStreamResources(stream?: StreamSubmission): void {
    if (!stream) return;
    clearTimeout(stream.timer);
    if (stream.localPath) {
      this.audioCache.markInUse(stream.localPath, false);
    }
  }

  private async submitStream(
    guildId: string,
    player: Player,
    attempt: PlaybackAttempt,
    encoded: string,
    localPath?: string
  ): Promise<void> {
    this.releaseStreamResources(attempt.stream);
    const stream: StreamSubmission = { id: randomUUID(), encoded, localPath, started: false, playing: false, failed: false };
    attempt.stream = stream;
    if (localPath && localPath.startsWith('relay:')) {
      attempt.triedTracks.add(localPath);
    } else {
      attempt.triedTracks.add(encoded);
      if (localPath) {
        attempt.triedTracks.add(`local:${localPath}`);
        this.audioCache.markInUse(localPath, true);
      } else if (attempt.track.identifier) {
        attempt.triedTracks.add(`${attempt.track.source}:${attempt.track.identifier}`);
      }
    }
    this.seekGuards.delete(guildId);
    this.trackStartRequestedAt.set(guildId, Date.now());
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
    this.setBufferingProgress(guildId, null);
    attempt.settle(true);
    this.consecutivePlaybackFailures.delete(guildId);
    if (!attempt.announced) {
      attempt.announced = true;
      await this.publishTrackStart(guildId, attempt.track);
      if (this.trackAnnounceHandler) {
        void Promise.resolve(this.trackAnnounceHandler(guildId, attempt.track)).catch((err) => {
          console.warn(`[Player] Track announce failed for guild ${guildId}:`, err);
        });
      }
    }
  }

  private failStream(guildId: string, player: Player, attempt: PlaybackAttempt, stream: StreamSubmission): void {
    if (!this.isCurrentAttempt(guildId, attempt) || attempt.stream !== stream || stream.failed) return;
    this.releaseStreamResources(stream);
    if (stream.localPath) {
      if (stream.localPath.startsWith('relay:')) {
        const [, relayNode, relayYtId] = stream.localPath.split(':');
        if (relayNode && relayYtId) {
          void this.audioRelay.deleteNodeCache(relayNode, relayYtId);
        }
      } else {
        this.preloadedLocalAudio.delete(attempt.track);
        this.audioCache.removeFile(stream.localPath);
      }
    }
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

    this.releaseStreamResources(attempt.stream);
    this.setBufferingProgress(guildId, null);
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
    if (this.emptyChannelStandby.has(guildId)) {
      return;
    }

    const queue = this.getQueue(guildId);
    const attempt = this.eventAttempt(guildId, data.track);
    if (!attempt || !this.isCurrentAttempt(guildId, attempt)) {
      console.warn(`[Player] Ignoring stale track end (${data.reason}) in guild ${guildId}`);
      return;
    }

    if (data.reason === 'loadFailed' || data.reason === 'cleanup') {
      if (
        data.reason === 'cleanup' &&
        queue.current &&
        !player.paused &&
        this.getHumanListenerCount(guildId) === 0
      ) {
        this.enterEmptyChannelStandby(guildId, player, attempt);
        return;
      }
      if (attempt.stream) {
        this.failStream(guildId, player, attempt, attempt.stream);
      } else {
        await this.recoverPlayback(guildId, player, attempt, data.reason);
      }
      return;
    }

    if (data.reason === 'stopped') {
      this.releaseStreamResources(attempt.stream);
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

    this.releaseStreamResources(attempt.stream);
    attempt.settle(true);
    if (this.playbackAttempts.get(guildId) === attempt) {
      this.playbackAttempts.delete(guildId);
    }
    this.consecutivePlaybackFailures.set(guildId, 0);
    const nextTrack = queue.next();
    if (nextTrack) {
      const generation = this.nextPlaybackGeneration(guildId);
      await this.playTrackLocked(guildId, nextTrack, generation);
    } else if (queue.autoplay) {
      const autoTrack = await this.resolveAutoplayTrack(queue);
      if (autoTrack) {
        const generation = this.nextPlaybackGeneration(guildId);
        await this.playTrackLocked(guildId, autoTrack, generation);
        return;
      }
      this.sessionOwners.delete(guildId);
      await this.publishState(guildId);
    } else {
      this.sessionOwners.delete(guildId);
      await this.publishState(guildId);
    }
  }

  private async resolveAutoplayTrack(queue: QueueManager): Promise<QueueTrack | null> {
    const seed = queue.history.at(-1);
    if (!seed) return null;

    const recentIds = new Set(
      queue.history.slice(-20).flatMap((t) => [t.identifier, t.url]).filter(Boolean)
    );
    const ytId = /^[a-zA-Z0-9_-]{11}$/.test(seed.identifier) ? seed.identifier : null;
    const queries = ytId
      ? [
          `https://www.youtube.com/watch?v=${ytId}&list=RD${ytId}`,
          `ytmsearch:${seed.author && seed.author !== 'Unknown' ? seed.author : seed.title}`,
        ]
      : [`ytmsearch:${seed.author && seed.author !== 'Unknown' ? `${seed.author} mix` : seed.title}`];

    for (const query of queries) {
      try {
        const res = await this.resolveWithFallback(query);
        const candidates = this.extractSearchTracks(res);
        const picked = candidates.find((candidate) => {
          const id = candidate.info.identifier;
          const uri = candidate.info.uri;
          if (!id || recentIds.has(id) || (uri && recentIds.has(uri))) return false;
          if (seed.maxDurationMs && (candidate.info.isStream || candidate.info.length > seed.maxDurationMs)) {
            return false;
          }
          return true;
        });
        if (picked) {
          return {
            encoded: picked.encoded,
            title: picked.info.title,
            author: picked.info.author || 'Unknown Artist',
            url: picked.info.uri || picked.info.identifier,
            identifier: picked.info.identifier,
            duration: picked.info.length,
            artworkUrl: getArtworkUrl({
              artworkUrl: picked.info.artworkUrl,
              sourceName: picked.info.sourceName,
              identifier: picked.info.identifier,
            }),
            source: picked.info.sourceName || 'youtube',
            requestedBy: 'Autoplay',
            maxDurationMs: seed.maxDurationMs,
          };
        }
      } catch (error) {
        console.warn(`[Autoplay] Failed query "${query}":`, error);
      }
    }
    return null;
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
      this.releaseStreamResources(existing.stream);
      existing.settle(false);
      this.playbackAttempts.delete(guildId);
    }
    this.seekGuards.delete(guildId);
    this.setBufferingProgress(guildId, null);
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
        this.scheduleQueuePreload(guildId);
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

  private getDiscordBotVoiceChannelId(guild: NonNullable<ReturnType<Client['guilds']['cache']['get']>>): string | null | undefined {
    const botUserId = this.client.user?.id;
    const botVoiceState = botUserId ? guild.voiceStates?.cache?.get(botUserId) : undefined;
    if (botVoiceState) {
      return botVoiceState.channelId ?? null;
    }
    const meVoice = guild.members?.me?.voice;
    if (meVoice) {
      return meVoice.channelId ?? null;
    }
    return undefined;
  }

  private isAdminDiscordUser(userId: string, explicitAdmin = false): boolean {
    return explicitAdmin || config.adminDiscordIds.includes(userId);
  }

  private isGuildVoiceConnected(guildId: string): boolean {
    const conn = this.shoukaku?.connections?.get(guildId);
    return Boolean(conn && conn.state !== Constants.State.DISCONNECTED && conn.channelId);
  }

  is24x7RemoteControlAllowed(guildId: string): boolean {
    const queue = this.queues.get(guildId);
    if (!queue || queue.loopMode !== 'queue') return false;
    return this.isGuildVoiceConnected(guildId);
  }

  private isGuildSessionActive(guildId: string): boolean {
    const queue = this.queues.get(guildId);
    const connected = this.isGuildVoiceConnected(guildId);
    const hasPlayerTrack = Boolean(this.shoukaku?.players?.get(guildId)?.track);
    return Boolean(queue?.current || hasPlayerTrack || (connected && (queue?.tracks.length ?? 0) > 0) || connected);
  }

  claimSessionOwner(guildId: string, userId: string | null | undefined): void {
    if (!userId) return;
    if (!this.sessionOwners.has(guildId)) {
      this.sessionOwners.set(guildId, userId);
    }
  }

  getActiveSessionConflictError(
    targetGuildId: string,
    userId: string | null | undefined,
    isAdmin = false
  ): string | null {
    if (!userId || this.isAdminDiscordUser(userId, isAdmin)) return null;

    const candidateGuildIds = new Set<string>([
      ...this.sessionOwners.keys(),
      ...this.queues.keys(),
      ...(this.shoukaku?.connections?.keys() ?? []),
    ]);

    for (const guildId of candidateGuildIds) {
      if (guildId === targetGuildId) continue;

      const ownerId =
        this.sessionOwners.get(guildId) ??
        this.queues.get(guildId)?.current?.requestedById ??
        null;
      if (ownerId !== userId) continue;

      if (!this.isGuildSessionActive(guildId)) {
        this.sessionOwners.delete(guildId);
        continue;
      }

      const guildName = this.client?.guilds?.cache?.get(guildId)?.name || 'another server';
      return `You already have an active music session in ${guildName}. Stop it before starting playback in another server.`;
    }
    return null;
  }

  private getHumanListenerCount(guildId: string): number {
    const guild = this.client?.guilds?.cache?.get(guildId);
    if (!guild) return -1;
    const conn = this.shoukaku?.connections?.get(guildId);
    const channelId = conn?.channelId ?? this.getDiscordBotVoiceChannelId(guild);
    if (!channelId) return -1;
    const channel = guild.channels?.cache?.get(channelId);
    if (!channel || !('members' in channel) || !channel.members) return -1;
    const members = channel.members as Iterable<unknown> & { values?: () => Iterable<{ user?: { bot?: boolean } }> };
    if (typeof members.values !== 'function') return -1;
    let humans = 0;
    for (const member of members.values()) {
      if (!member.user?.bot) humans++;
    }
    return humans;
  }

  private getStandbyPositionMs(guildId: string): number | null {
    const standby = this.emptyChannelStandby.get(guildId);
    if (!standby) return null;
    const queue = this.queues.get(guildId);
    const duration = queue?.current?.duration ?? 0;
    const elapsed = standby.trackStartPositionMs + Math.max(0, Date.now() - standby.trackStartedAt);
    return duration > 0 ? Math.min(elapsed, duration) : elapsed;
  }

  private clearEmptyChannelStandby(guildId: string): void {
    const standby = this.emptyChannelStandby.get(guildId);
    if (standby?.timer) {
      clearInterval(standby.timer);
    }
    this.emptyChannelStandby.delete(guildId);
    this.pendingResumeSeekMs.delete(guildId);
  }

  handleVoiceChannelBecameEmpty(guildId: string): void {
    if (this.emptyChannelStandby.has(guildId)) return;
    if (this.getHumanListenerCount(guildId) !== 0) return;

    const queue = this.queues.get(guildId);
    const player = this.shoukaku?.players?.get(guildId);
    if (!queue?.current || !player || player.paused) return;

    const attempt = this.playbackAttempts.get(guildId);
    this.enterEmptyChannelStandby(guildId, player, attempt ?? undefined);
  }

  private enterEmptyChannelStandby(guildId: string, player: Player, attempt?: PlaybackAttempt): void {
    this.clearEmptyChannelStandby(guildId);
    if (attempt) {
      this.releaseStreamResources(attempt.stream);
      attempt.settle(true);
      if (this.playbackAttempts.get(guildId) === attempt) {
        this.playbackAttempts.delete(guildId);
      }
    } else {
      const existing = this.playbackAttempts.get(guildId);
      if (existing) {
        this.releaseStreamResources(existing.stream);
        existing.settle(true);
        this.playbackAttempts.delete(guildId);
      }
    }
    this.consecutivePlaybackFailures.set(guildId, 0);

    const queue = this.getQueue(guildId);
    const startPos = Math.max(0, player.position || 0);
    const timer = setInterval(() => {
      void this.tickEmptyChannelStandby(guildId);
    }, 5000);
    if (typeof timer.unref === 'function') timer.unref();

    this.emptyChannelStandby.set(guildId, {
      trackStartedAt: Date.now(),
      trackStartPositionMs: startPos,
      timer,
    });
    console.log(
      `[24x7] Voice channel empty in guild ${guildId}; keeping live clock active on "${queue.current?.title ?? 'track'}" at ${Math.round(startPos / 1000)}s`
    );
    void this.publishState(guildId);
  }

  private async tickEmptyChannelStandby(guildId: string): Promise<void> {
    const standby = this.emptyChannelStandby.get(guildId);
    if (!standby) return;

    // If a listener returned before the event hook triggered, resume live audio.
    if (this.getHumanListenerCount(guildId) > 0) {
      await this.resumeFromEmptyChannelStandby(guildId);
      return;
    }

    const queue = this.getQueue(guildId);
    if (!queue.current) {
      this.clearEmptyChannelStandby(guildId);
      return;
    }

    const duration = queue.current.duration || 0;
    const elapsed = standby.trackStartPositionMs + Math.max(0, Date.now() - standby.trackStartedAt);
    if (duration > 0 && elapsed >= duration) {
      const nextTrack = queue.next();
      if (!nextTrack) {
        this.clearEmptyChannelStandby(guildId);
        this.sessionOwners.delete(guildId);
        await this.publishState(guildId);
        return;
      }
      standby.trackStartedAt = Date.now();
      standby.trackStartPositionMs = 0;
      console.log(`[24x7] Virtual clock advanced guild ${guildId} to "${nextTrack.title}"`);
    }

    await this.publishState(guildId);
  }

  async resumeFromEmptyChannelStandby(guildId: string): Promise<boolean> {
    if (!this.emptyChannelStandby.has(guildId)) return false;
    return this.runGuildOperation(guildId, async () => {
      const standby = this.emptyChannelStandby.get(guildId);
      if (!standby) return false;

      const queue = this.getQueue(guildId);
      let track = queue.current;
      let offsetMs = this.getStandbyPositionMs(guildId) ?? 0;

      if (track && track.duration > 0 && offsetMs >= track.duration - 5000) {
        track = queue.next();
        offsetMs = 0;
      }

      this.clearEmptyChannelStandby(guildId);
      if (!track) {
        this.sessionOwners.delete(guildId);
        await this.publishState(guildId);
        return false;
      }

      const player = this.shoukaku.players.get(guildId);
      if (!player) {
        await this.publishState(guildId);
        return false;
      }

      if (offsetMs > 3000) {
        this.pendingResumeSeekMs.set(guildId, offsetMs);
      }
      console.log(
        `[24x7] Listener joined guild ${guildId}; resuming "${track.title}" live at ${Math.round(offsetMs / 1000)}s`
      );
      const generation = this.nextPlaybackGeneration(guildId);
      return this.playTrackLocked(guildId, track, generation);
    });
  }

  private async destroyVoicePlayer(guildId: string): Promise<void> {
    this.leavingVoiceGuilds.add(guildId);
    try {
      this.clearEmptyChannelStandby(guildId);
      await this.shoukaku.leaveVoiceChannel(guildId).catch(() => undefined);
      this.shoukaku.connections.delete(guildId);
      this.shoukaku.players.delete(guildId);
      this.sessionOwners.delete(guildId);
    } finally {
      this.leavingVoiceGuilds.delete(guildId);
    }
  }

  async handleExternalVoiceDisconnect(guildId: string): Promise<boolean> {
    if (this.leavingVoiceGuilds.has(guildId)) return false;
    return this.runGuildOperation(guildId, async () => {
      if (this.leavingVoiceGuilds.has(guildId)) return false;
      const guild = this.client.guilds.cache.get(guildId);
      const botVoiceChannelId = guild ? this.getDiscordBotVoiceChannelId(guild) : undefined;
      if (botVoiceChannelId) {
        // Bot was moved to another voice channel or already rejoined.
        return false;
      }

      const connection = this.shoukaku.connections.get(guildId);
      const player = this.shoukaku.players.get(guildId);
      const queue = this.getQueue(guildId);
      if (!connection && !player && !queue.current) {
        return false;
      }

      console.warn(`[Player] Cleaning up disconnected voice state in guild ${guildId}`);
      this.invalidatePlayback(guildId);
      queue.current = null;
      this.nodeRouter.clearGuildAssignment(guildId);
      this.trackStartRequestedAt.delete(guildId);
      await this.destroyVoicePlayer(guildId);
      await this.publishState(guildId);
      return true;
    });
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
      const connection = this.shoukaku.connections.get(guildId);
      const botVoiceChannelId = this.getDiscordBotVoiceChannelId(guild);
      const connectionDead =
        !connection ||
        connection.state === Constants.State.DISCONNECTED ||
        !connection.channelId ||
        !connection.sessionId ||
        !connection.serverUpdate;
      const discordDisconnected = botVoiceChannelId === null;

      if (connectionDead || discordDisconnected) {
        console.warn(
          `[Player] Clearing stale/disconnected voice player in guild ${guildId} before joining ${channelId}`
        );
        await this.destroyVoicePlayer(guildId);
        player = undefined;
      } else {
        const activeChannelId = connection.channelId;
        if (activeChannelId && activeChannelId !== channelId) {
          throw new Error('The bot is already active in another voice channel');
        }
        const targetVolume = this.getQueue(guildId).volume;
        if (player.volume !== targetVolume) {
          await player.setGlobalVolume(targetVolume);
        }
        return player;
      }
    }

    await this.connectLavalink();

    await this.refreshGuildRegionHint(guildId);
    await this.refreshGuildNodeOverride(guildId);
    const dedicated24x7 = this.getPreferred24x7NodeName(guildId);
    const chosenName = dedicated24x7 ?? this.nodeRouter.selectNode({
      guildId,
      regionHint: this.getGuildRegionHint(guildId),
      isYouTube: true,
    });
    this.pendingNodeForJoin = chosenName;
    const node = this.shoukaku.options.nodeResolver(this.shoukaku.nodes);
    if (!node) {
      this.pendingNodeForJoin = null;
      throw new Error('No Lavalink nodes available');
    }

    const shardId = guild.shardId ?? 0;

    try {
      player = await this.shoukaku.joinVoiceChannel({
        guildId,
        channelId,
        shardId,
        deaf: true,
      });
    } finally {
      this.pendingNodeForJoin = null;
    }
    if (player.node?.name) {
      this.nodeRouter.assignGuild(guildId, player.node.name);
    }

    // Set up event handlers
    player.on('start', async (data) => {
      if (player.node?.name) {
        this.nodeRouter.assignGuild(guildId, player.node.name);
        this.nodeRouter.clearYouTubeBlocked(player.node.name);
      }
      const requestedAt = this.trackStartRequestedAt.get(guildId);
      if (requestedAt) {
        this.nodeRouter.recordDeliveryLatency(player.node.name, Date.now() - requestedAt);
        this.trackStartRequestedAt.delete(guildId);
      }
      const attempt = this.eventAttempt(guildId, data.track);
      if (!attempt) return;

      await this.confirmStream(guildId, attempt);
      const seekMs = this.pendingResumeSeekMs.get(guildId);
      if (seekMs && seekMs > 0) {
        this.pendingResumeSeekMs.delete(guildId);
        this.seekGuards.set(guildId, { targetMs: seekMs, expiresAt: Date.now() + 1800 });
        player.position = seekMs;
        void player.seekTo(seekMs).catch((err) => {
          console.warn(`[24x7] Failed to seek to ${seekMs}ms on resume in guild ${guildId}:`, err);
        });
      }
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
      const exceptionCause = error.exception?.cause || '';
      console.error(`[Player] Exception on node ${nodeName} in guild ${guildId}:`, error);

      if (isYouTubeIpBlockError(exceptionMessage, exceptionCause) && !this.nodeRouter.hasOnlineResidentialRelay()) {
        this.markYouTubeBlocked(exceptionMessage, nodeName);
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
        void this.handleExternalVoiceDisconnect(guildId).catch((error) => {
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

  public getCachedAutocomplete(query: string): Track[] | null {
    const key = query.trim().toLowerCase();
    if (!key) return null;
    const hit = this.autocompleteCache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
      this.autocompleteCache.delete(key);
      return null;
    }
    // Refresh insertion order for simple LRU eviction
    this.autocompleteCache.delete(key);
    this.autocompleteCache.set(key, hit);
    return hit.tracks;
  }

  private setCachedAutocomplete(query: string, tracks: Track[]): void {
    const key = query.trim().toLowerCase();
    if (!key || tracks.length === 0) return;
    const MAX_ENTRIES = 500;
    const TTL_MS = 120_000;
    if (this.autocompleteCache.size >= MAX_ENTRIES) {
      const oldestKey = this.autocompleteCache.keys().next().value;
      if (oldestKey !== undefined) this.autocompleteCache.delete(oldestKey);
    }
    this.autocompleteCache.set(key, { expiresAt: Date.now() + TTL_MS, tracks });
  }

  async searchAutocomplete(query: string, timeoutMs: number = 1800): Promise<Track[]> {
    const trimmed = query.trim();
    if (trimmed.length < 2 || isUnsafeLocalIdentifier(trimmed) || isSafeExternalUrl(trimmed)) {
      return [];
    }

    const cached = this.getCachedAutocomplete(trimmed);
    if (cached) return cached;

    const key = trimmed.toLowerCase();
    const existing = this.autocompleteInFlight.get(key);
    if (existing) return existing;

    const lookup = (async (): Promise<Track[]> => {
      await this.connectLavalink();
      const connected = this.getConnectedNodes();
      if (connected.length === 0) return [];

      // Prefer lowest-RTT datacenter node first for snappy <3s Discord autocomplete.
      const ordered = [...connected].sort((a, b) => {
        const aRes = this.audioRelay.isResidentialNode(a.name) ? 1 : 0;
        const bRes = this.audioRelay.isResidentialNode(b.name) ? 1 : 0;
        if (aRes !== bRes) return aRes - bRes;
        const aRtt = this.nodeRouter.getNodeState?.(a.name)?.agentRttMs ?? 9999;
        const bRtt = this.nodeRouter.getNodeState?.(b.name)?.agentRttMs ?? 9999;
        return aRtt - bRtt;
      });

      const resolveOne = async (prefix: string, node: Node): Promise<Track[]> => {
        let timer: NodeJS.Timeout | undefined;
        try {
          const timeoutPromise = new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), timeoutMs);
          });
          const res = await Promise.race([
            node.rest.resolve(`${prefix}:${trimmed}`),
            timeoutPromise,
          ]);
          return this.extractSearchTracks(res);
        } catch (err) {
          console.warn(`[Autocomplete] ${prefix} failed on ${node.name}:`, err instanceof Error ? err.message : err);
          return [];
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      const start = Date.now();
      let tracks = await resolveOne('ytmsearch', ordered[0]);
      if (tracks.length === 0 && Date.now() - start < timeoutMs - 250) {
        tracks = await resolveOne('ytsearch', ordered[0]);
      }
      if (tracks.length === 0 && ordered[1] && Date.now() - start < timeoutMs - 250) {
        tracks = await resolveOne('ytmsearch', ordered[1]);
      }

      const seen = new Set<string>();
      const unique: Track[] = [];
      for (const track of tracks) {
        const id = track.info.identifier || track.info.uri || track.info.title;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        unique.push(track);
        if (unique.length >= 10) break;
      }

      if (unique.length > 0) {
        this.setCachedAutocomplete(trimmed, unique);
      }
      return unique;
    })().finally(() => {
      this.autocompleteInFlight.delete(key);
    });

    this.autocompleteInFlight.set(key, lookup);
    return lookup;
  }

  async search(query: string, source: string = 'ytmsearch'): Promise<LavalinkResponse | undefined> {
    await this.connectLavalink();

    const trimmed = query.trim();
    if (!trimmed || isUnsafeLocalIdentifier(trimmed)) {
      return undefined;
    }
    const hasSearchPrefix = SAFE_SEARCH_PREFIX_RE.test(trimmed);
    const isPlainTextQuery = !isSafeExternalUrl(trimmed) && !hasSearchPrefix;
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
          this.scheduleQueuePreload(guildId);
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

  private resetStandbyToTrack(guildId: string, track: QueueTrack): void {
    const standby = this.emptyChannelStandby.get(guildId);
    if (!standby) return;
    const queue = this.getQueue(guildId);
    if (queue.current && queue.current !== track) {
      queue.history.push(queue.current);
      if (queue.history.length > 100) queue.history.shift();
    }
    queue.current = track;
    if (track.requestedById) {
      this.claimSessionOwner(guildId, track.requestedById);
    }
    standby.trackStartedAt = Date.now();
    standby.trackStartPositionMs = 0;
  }

  private async playTrackLocked(
    guildId: string,
    track: QueueTrack,
    generation: number
  ): Promise<boolean> {
    // If nobody is in VC and we're already running the live 24x7 clock, swap the
    // track cleanly on the virtual clock instead of pushing dead frames to Lavalink.
    if (this.emptyChannelStandby.has(guildId) && !this.pendingResumeSeekMs.has(guildId)) {
      this.resetStandbyToTrack(guildId, track);
      this.scheduleQueuePreload(guildId);
      await this.publishState(guildId);
      return true;
    }

    // Preserve pendingResumeSeekMs if called by resumeFromEmptyChannelStandby
    const savedSeekMs = this.pendingResumeSeekMs.get(guildId);
    this.clearEmptyChannelStandby(guildId);
    if (savedSeekMs !== undefined) {
      this.pendingResumeSeekMs.set(guildId, savedSeekMs);
    }
    const queue = this.getQueue(guildId);
    if (queue.current && queue.current !== track) {
      queue.history.push(queue.current);
      if (queue.history.length > 100) queue.history.shift();
    }
    queue.current = track;
    if (track.requestedById) {
      this.claimSessionOwner(guildId, track.requestedById);
    }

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
      this.releaseStreamResources(previousAttempt.stream);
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

    if (queue.preloadMode && !this.hasLocalAudioReadySync(track)) {
      if (previousAttempt?.stream || player.track) {
        await player.stopTrack().catch(() => undefined);
        player.track = null;
        player.position = 0;
      }
      this.setBufferingProgress(guildId, 0);
      await this.publishState(guildId);
    } else {
      this.setBufferingProgress(guildId, null);
    }

    await this.refreshGuildNodeOverride(guildId);
    const started = await this.startTrackOnAvailableNode(
      guildId,
      player,
      attempt,
      this.getPlaybackNodes(player)
    );
    if (!started) {
      return this.advanceAfterPlaybackFailure(guildId, attempt);
    }
    this.scheduleQueuePreload(guildId, PRELOAD_START_DELAY_MS);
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
      const currentPos = this.getStandbyPositionMs(guildId) ?? player?.position ?? 0;
      if ((player || this.emptyChannelStandby.has(guildId)) && (currentPos > 3000 || queue.history.length === 0)) {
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
      if (mode === 'queue') {
        const dedicated = this.getPreferred24x7NodeName(guildId);
        if (dedicated) {
          this.nodeRouter.assignGuild(guildId, dedicated);
        }
        this.scheduleQueuePreload(guildId);
      }
      await this.publishState(guildId);
    });
  }

  async setPreloadMode(guildId: string, enabled: boolean): Promise<void> {
    await this.runGuildOperation(guildId, async () => {
      this.getQueue(guildId).preloadMode = enabled;
      if (enabled) this.scheduleQueuePreload(guildId);
      await this.publishState(guildId);
    });
  }

  async shuffleQueue(guildId: string): Promise<void> {
    await this.runGuildOperation(guildId, async () => {
      this.getQueue(guildId).shuffle();
      this.scheduleQueuePreload(guildId);
      await this.publishState(guildId);
    });
  }

  async setAutoplay(guildId: string, enabled: boolean): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const queue = this.getQueue(guildId);
      queue.autoplay = enabled;
      await this.publishState(guildId);
      return queue.autoplay;
    });
  }

  async removeDuplicates(guildId: string): Promise<number> {
    return this.runGuildOperation(guildId, async () => {
      const queue = this.getQueue(guildId);
      const removed = queue.removeDuplicates();
      if (removed > 0) {
        this.scheduleQueuePreload(guildId);
        await this.publishState(guildId);
      }
      return removed;
    });
  }

  async setFilterPreset(guildId: string, preset: FilterPreset): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const player = this.shoukaku.players.get(guildId);
      const queue = this.getQueue(guildId);
      if (!player || !queue.current) return false;

      const wasPaused = player.paused;
      const options = FILTER_PRESETS[preset];
      if (!options) {
        await player.clearFilters();
      } else {
        await player.setFilters(options);
      }
      if (wasPaused) {
        player.paused = true;
      }
      queue.activeFilter = preset;
      await this.publishState(guildId);
      return true;
    });
  }

  async clearQueue(guildId: string): Promise<void> {
    await this.runGuildOperation(guildId, async () => {
      this.getQueue(guildId).clear();
      this.clearPreloadDelayTimer(guildId);
      this.preloadDirty.delete(guildId);
      await this.publishState(guildId);
    });
  }

  async removeQueuedTrack(guildId: string, index: number, expectedId?: string): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const removed = this.getQueue(guildId).remove(index, expectedId);
      if (!removed) return false;
      this.scheduleQueuePreload(guildId);
      await this.publishState(guildId);
      return true;
    });
  }

  async moveQueuedTrack(guildId: string, from: number, to: number, sourceId?: string, targetId?: string): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const moved = this.getQueue(guildId).move(from, to, sourceId, targetId);
      if (!moved) return false;
      this.scheduleQueuePreload(guildId);
      await this.publishState(guildId);
      return true;
    });
  }

  async stop(guildId: string): Promise<void> {
    await this.runGuildOperation(guildId, () => this.stopLocked(guildId));
  }

  private async stopLocked(guildId: string): Promise<void> {
    this.invalidatePlayback(guildId);
    this.clearEmptyChannelStandby(guildId);
    this.clearPreloadDelayTimer(guildId);
    this.preloadDirty.delete(guildId);
    this.consecutivePlaybackFailures.delete(guildId);
    this.sessionOwners.delete(guildId);
    this.getQueue(guildId).reset();

    const player = this.shoukaku.players.get(guildId);
    if (player) await player.stopTrack();
    await this.publishState(guildId);
  }

  async disconnect(guildId: string): Promise<void> {
    this.leavingVoiceGuilds.add(guildId);
    try {
      await this.stop(guildId);
      await this.shoukaku.leaveVoiceChannel(guildId);
      this.queues.delete(guildId);
      this.clearEmptyChannelStandby(guildId);
      this.sessionOwners.delete(guildId);
      this.nodeRouter.clearGuildAssignment(guildId);
      this.trackStartRequestedAt.delete(guildId);
      this.clearPreloadDelayTimer(guildId);
      this.preloadDirty.delete(guildId);
      this.seekGuards.delete(guildId);
    } finally {
      this.leavingVoiceGuilds.delete(guildId);
    }
  }

  async setVolume(guildId: string, volume: number): Promise<boolean> {
    return this.runGuildOperation(guildId, async () => {
      const player = this.shoukaku.players.get(guildId);
      if (!player) return false;
      const wasPaused = player.paused;
      const clampedVolume = Math.max(0, Math.min(100, Math.round(volume)));
      await player.setGlobalVolume(clampedVolume);
      // Shoukaku's update({ volume }) clears player.paused unless noReplace=true; preserve pause state.
      if (wasPaused) {
        player.paused = true;
      }
      const queue = this.getQueue(guildId);
      queue.volume = clampedVolume;
      await this.publishState(guildId);
      return true;
    });
  }

  private async seekPlayerLocked(guildId: string, positionMs: number): Promise<boolean> {
    const queue = this.getQueue(guildId);
    if (!queue.current) return false;

    const standby = this.emptyChannelStandby.get(guildId);
    if (standby) {
      const duration = queue.current.duration || positionMs;
      const targetMs = Math.max(0, Math.min(positionMs, duration));
      standby.trackStartPositionMs = targetMs;
      standby.trackStartedAt = Date.now();
      await this.publishState(guildId);
      return true;
    }

    const player = this.shoukaku.players.get(guildId);
    if (!player) return false;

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
      this.clearEmptyChannelStandby(guildId);
      await player.setPaused(true);
      await this.publishState(guildId);
      return true;
    });
  }

  async resume(guildId: string): Promise<boolean> {
    if (this.emptyChannelStandby.has(guildId)) {
      return this.resumeFromEmptyChannelStandby(guildId);
    }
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
    const bufferedPct = this.bufferingProgress.get(guildId);
    const isBuffering = bufferedPct !== undefined && queue.current !== null;
    const standbyPos = this.getStandbyPositionMs(guildId);
    const inStandby = standbyPos !== null && queue.current !== null;

    return {
      guildId,
      isPlaying: inStandby ? true : !isBuffering && player ? !player.paused && queue.current !== null : false,
      isPaused: inStandby ? false : player?.paused || false,
      isBuffering: inStandby ? false : isBuffering,
      bufferProgress: inStandby ? 100 : isBuffering ? bufferedPct : queue.current ? 100 : 0,
      preloadMode: queue.preloadMode,
      currentTrack: queue.current,
      positionMs: inStandby ? standbyPos : player?.position || 0,
      volume: queue.volume,
      loopMode: queue.loopMode,
      autoplay: queue.autoplay,
      activeFilter: queue.activeFilter,
      queue: queue.tracks,
      activeNode: (() => {
        const nodeName = player?.node?.name ?? this.nodeRouter.getAssignedNode(guildId);
        if (!nodeName) return null;
        const st = this.nodeRouter.getNodeState(nodeName);
        if (!st) return { name: nodeName, location: nodeName, dataCenter: nodeName };
        return {
          name: nodeName,
          location: st.metrics?.location || st.config.location,
          dataCenter: st.metrics?.data_center || st.config.dataCenter,
        };
      })(),
    };
  }

  async publishState(guildId: string): Promise<void> {
    const state = this.getState(guildId);
    const serialized = JSON.stringify(state);
    if (this.stateChangeHandler) {
      Promise.resolve(this.stateChangeHandler(guildId, state)).catch((err) => {
        console.error('[MusicManager] stateChangeHandler error:', err);
      });
    }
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
