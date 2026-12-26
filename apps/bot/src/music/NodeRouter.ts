/**
 * Multi-node Lavalink router & scoring engine.
 * Evaluates geographic/voice-region proximity, measured RTT, CPU/RAM headroom,
 * active player capacity, Lavalink frame health, delivery latency, and
 * YouTube block status to pick the optimal audio node for each guild.
 */

import type { NodeOption } from 'shoukaku';

export type NodeRegion = 'au' | 'in' | 'na' | 'eu' | 'local';

export interface ClusterNodeConfig {
  name: string;
  label: string;
  url: string;
  auth: string;
  secure?: boolean;
  group?: string;
  agentUrl?: string;
  region: NodeRegion;
  country: string;
  location: string;
  dataCenter: string;
  maxPlayers: number;
  capacityWeight: number;
  isResidential?: boolean;
}

export interface AgentMetrics {
  node_id: string;
  label?: string;
  region?: string;
  country?: string;
  location?: string;
  data_center?: string;
  architecture: string;
  cpu_cores: number;
  cpu_percent: number;
  load_1m: number;
  ram_total_mb: number;
  ram_avail_mb: number;
  disk_total_gb: number;
  disk_avail_gb: number;
  uptime_s: number;
  timestamp: number;
}

export interface LavalinkNodeStats {
  players: number;
  playingPlayers: number;
  lavalinkLoad?: number;
  systemLoad?: number;
  frameDeficit?: number;
  frameNulled?: number;
  frameSent?: number;
}

export interface NodeRuntimeState {
  config: ClusterNodeConfig;
  connected: boolean;
  agentOnline: boolean;
  agentRttMs: number | null;
  metrics: AgentMetrics | null;
  stats: LavalinkNodeStats;
  deliveryLatencyMs: number | null;
  ytBlockedUntil: number;
  lastUpdated: number;
}

export interface NodeScoreBreakdown {
  name: string;
  eligible: boolean;
  ineligibleReason?: string;
  score: number;
  geoRtt: number;
  cpuRam: number;
  capacity: number;
  audioHealth: number;
  delivery: number;
  residentialBonus: number;
}

export interface SelectNodeOptions {
  guildId: string;
  regionHint?: string | null;
  isYouTube?: boolean;
  excludeNodes?: Set<string>;
  preferSticky?: boolean;
  preferOverride?: boolean;
}

export interface OverrideEligibility {
  allowed: boolean;
  reason?: string;
  overrideCap: number;
}

export const OVERRIDE_GUARDRAILS = {
  maxCpuPercent: 75,
  minRamAvailMb: 1024,
  minDiskAvailGb: 2.0,
  maxFrameDeficitRatio: 0.05,
  maxCapacityRatio: 0.8,
} as const;

export function getOverrideCap(maxPlayers: number): number {
  return Math.max(1, Math.floor(maxPlayers * OVERRIDE_GUARDRAILS.maxCapacityRatio));
}

export interface ClusterSnapshotNode {
  name: string;
  label: string;
  region: string;
  country: string;
  location: string;
  data_center: string;
  architecture: string;
  connected: boolean;
  online: boolean;
  is_residential: boolean;
  score: number;
  cpu_percent: number;
  load_1m: number;
  ram_avail_mb: number;
  ram_total_mb: number;
  disk_avail_gb: number;
  active_players: number;
  max_players: number;
  rtt_ms: number | null;
  delivery_ms: number | null;
  frame_deficit_ratio: number;
  yt_blocked: boolean;
  uptime_s: number;
}

const REGION_DISTANCE_SCORE: Record<string, Record<string, number>> = {
  in: { in: 1.0, au: 0.35, eu: 0.35, na: 0.15, local: 0.9 },
  au: { au: 1.0, in: 0.35, na: 0.3, eu: 0.2, local: 0.9 },
  na: { na: 1.0, eu: 0.65, au: 0.3, in: 0.15, local: 0.9 },
  eu: { eu: 1.0, na: 0.7, in: 0.35, au: 0.2, local: 0.9 },
  local: { local: 1.0, in: 0.9, au: 0.9, na: 0.9, eu: 0.9 },
};

const WEIGHTS = {
  geoRtt: 0.35,
  cpuRam: 0.25,
  capacity: 0.20,
  audioHealth: 0.15,
  delivery: 0.05,
};

const GEO_WEIGHTS = {
  geo: 0.55,
  cpuRam: 0.20,
  capacity: 0.15,
  audioHealth: 0.07,
  delivery: 0.03,
};

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** Map a Discord RTC voice region or ISO country code to our coarse node region. */
export function normalizeRegionHint(hint?: string | null): NodeRegion | null {
  if (!hint) return null;
  const v = hint.trim().toLowerCase();
  if (!v || v === 'automatic') return null;

  if (
    v.includes('india') ||
    v.includes('mumbai') ||
    v.includes('singapore') ||
    v.includes('seas') ||
    v.includes('south-east-asia') ||
    v.includes('southeastasia') ||
    v.includes('hongkong') ||
    v.includes('hong-kong') ||
    ['in', 'lk', 'bd', 'pk', 'np', 'sg', 'my', 'th', 'id', 'vn', 'ae', 'sgp', 'maa', 'bom', 'del', 'hyd', 'blr'].includes(v)
  ) {
    return 'in';
  }
  if (
    v.includes('sydney') ||
    v.includes('australia') ||
    v.includes('japan') ||
    v.includes('tokyo') ||
    v.includes('korea') ||
    v.includes('south-korea') ||
    ['au', 'nz', 'jp', 'kr', 'ph', 'tw'].includes(v)
  ) {
    return 'au';
  }
  if (
    v.startsWith('us') ||
    v.includes('brazil') ||
    v.includes('canada') ||
    v.includes('montreal') ||
    v.includes('seattle') ||
    v.includes('atlanta') ||
    v.includes('newark') ||
    v.includes('chicago') ||
    ['us', 'ca', 'mx', 'br', 'ar', 'cl', 'co'].includes(v)
  ) {
    return 'na';
  }
  if (
    v.includes('rotterdam') ||
    v.includes('europe') ||
    v.includes('london') ||
    v.includes('frankfurt') ||
    v.includes('paris') ||
    v.includes('amsterdam') ||
    v.includes('dublin') ||
    ['gb', 'uk', 'de', 'fr', 'nl', 'es', 'it', 'se', 'no', 'pl', 'fi', 'ie'].includes(v)
  ) {
    return 'na';
  }
  return null;
}

/**
 * Return true only for real YouTube IP/bot-check/rate-limit errors, NOT
 * per-video errors like "This video is not available" or "Video unavailable"
 * (which also throw AllClientsFailedException).
 */
export function isYouTubeIpBlockError(message: string, cause = ''): boolean {
  const combined = `${message}\n${cause}`.toLowerCase();
  if (!combined.trim()) return false;

  // Explicit bot-check / rate-limit signals override generic unavailability text.
  const isBotOrRateLimit =
    combined.includes('sign in to confirm') ||
    combined.includes('not a bot') ||
    combined.includes('bot mitigations') ||
    combined.includes('too many requests') ||
    combined.includes('http 429') ||
    combined.includes('status code 429');
  if (isBotOrRateLimit) return true;

  // Generic per-video unavailability (deleted, region-locked, private, copyright).
  const isVideoUnavailable =
    combined.includes('this video is not available') ||
    combined.includes('video unavailable') ||
    combined.includes('private video') ||
    combined.includes('members-only') ||
    combined.includes('copyright') ||
    combined.includes('has been removed');
  if (isVideoUnavailable) return false;

  return combined.includes('requires login');
}

export class NodeRouter {
  private readonly states = new Map<string, NodeRuntimeState>();
  private readonly guildAssignments = new Map<string, string>();
  private readonly guildOverrides = new Map<string, string>();
  private readonly agentToken: string;
  private pollTimer: NodeJS.Timeout | null = null;
  private publishCallback: ((snapshot: ClusterSnapshotNode[], assignments: Record<string, string>) => Promise<void>) | null = null;

  constructor(configs: ClusterNodeConfig[], agentToken = '') {
    this.agentToken = agentToken;
    for (const cfg of configs) {
      this.states.set(cfg.name, {
        config: cfg,
        connected: false,
        agentOnline: false,
        agentRttMs: null,
        metrics: null,
        stats: { players: 0, playingPlayers: 0 },
        deliveryLatencyMs: null,
        ytBlockedUntil: 0,
        lastUpdated: 0,
      });
    }
  }

  public getShoukakuNodes(): NodeOption[] {
    return [...this.states.values()].map(({ config }) => ({
      name: config.name,
      url: config.url,
      auth: config.auth,
      secure: Boolean(config.secure),
      group: config.group ?? config.region,
    }));
  }

  public setPublishCallback(
    cb: (snapshot: ClusterSnapshotNode[], assignments: Record<string, string>) => Promise<void>
  ): void {
    this.publishCallback = cb;
  }

  public startPolling(intervalMs = 5000): void {
    if (this.pollTimer) return;
    void this.pollAllAgents();
    this.pollTimer = setInterval(() => {
      void this.pollAllAgents();
    }, intervalMs);
    if (typeof this.pollTimer.unref === 'function') {
      this.pollTimer.unref();
    }
  }

  public stopPolling(): void {
    if (!this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  public setConnected(name: string, connected: boolean): void {
    const state = this.states.get(name);
    if (!state) return;
    state.connected = connected;
    state.lastUpdated = Date.now();
  }

  public updateLavalinkStats(
    name: string,
    stats: {
      players?: number;
      playingPlayers?: number;
      cpu?: { lavalinkLoad?: number; systemLoad?: number };
      frameStats?: { sent?: number; deficit?: number; nulled?: number } | null;
    }
  ): void {
    const state = this.states.get(name);
    if (!state) return;
    state.stats = {
      players: stats.players ?? state.stats.players,
      playingPlayers: stats.playingPlayers ?? state.stats.playingPlayers,
      lavalinkLoad: stats.cpu?.lavalinkLoad ?? state.stats.lavalinkLoad,
      systemLoad: stats.cpu?.systemLoad ?? state.stats.systemLoad,
      frameSent: stats.frameStats?.sent ?? 0,
      frameDeficit: stats.frameStats?.deficit ?? 0,
      frameNulled: stats.frameStats?.nulled ?? 0,
    };
    state.lastUpdated = Date.now();
  }

  public recordDeliveryLatency(name: string, latencyMs: number): void {
    const state = this.states.get(name);
    if (!state || !Number.isFinite(latencyMs) || latencyMs < 0) return;
    const clamped = Math.min(10_000, latencyMs);
    if (state.deliveryLatencyMs === null) {
      state.deliveryLatencyMs = clamped;
    } else {
      // EWMA smoothing
      state.deliveryLatencyMs = Math.round(state.deliveryLatencyMs * 0.7 + clamped * 0.3);
    }
  }

  public markYouTubeBlocked(name: string, durationMs = 15 * 60 * 1000): void {
    const state = this.states.get(name);
    if (!state) return;
    state.ytBlockedUntil = Date.now() + durationMs;
  }

  public clearYouTubeBlocked(name: string): void {
    const state = this.states.get(name);
    if (!state) return;
    state.ytBlockedUntil = 0;
  }

  public isNodeYouTubeBlocked(name: string, now = Date.now()): boolean {
    const state = this.states.get(name);
    return Boolean(state && state.ytBlockedUntil > now);
  }

  public isAnyDatacenterYouTubeBlocked(now = Date.now()): boolean {
    for (const state of this.states.values()) {
      if (!state.config.isResidential && state.ytBlockedUntil > now) return true;
    }
    return false;
  }

  public hasOnlineResidentialRelay(): boolean {
    for (const state of this.states.values()) {
      if (state.config.isResidential && state.agentOnline) return true;
    }
    return false;
  }

  public assignGuild(guildId: string, nodeName: string): void {
    if (this.states.has(nodeName)) {
      this.guildAssignments.set(guildId, nodeName);
    }
  }

  public getAssignedNode(guildId: string): string | undefined {
    return this.guildAssignments.get(guildId);
  }

  public clearGuildAssignment(guildId: string): void {
    this.guildAssignments.delete(guildId);
  }

  public getNodeState(nodeName: string): NodeRuntimeState | undefined {
    return this.states.get(nodeName);
  }

  public setGuildOverride(guildId: string, nodeName: string | null): void {
    if (!nodeName || !this.states.has(nodeName)) {
      this.guildOverrides.delete(guildId);
      return;
    }
    this.guildOverrides.set(guildId, nodeName);
  }

  public getGuildOverride(guildId: string): string | undefined {
    return this.guildOverrides.get(guildId);
  }

  public checkOverrideEligibility(
    state: NodeRuntimeState,
    options: { isYouTube?: boolean; excludeNodes?: Set<string>; currentNodeName?: string | null; now?: number } = {}
  ): OverrideEligibility {
    const now = options.now ?? Date.now();
    const { config } = state;
    const overrideCap = getOverrideCap(config.maxPlayers);
    const relayActive = this.hasOnlineResidentialRelay();

    if (options.excludeNodes?.has(config.name)) {
      return { allowed: false, reason: 'excluded', overrideCap };
    }
    if (!state.connected) {
      return { allowed: false, reason: 'offline', overrideCap };
    }
    if (options.isYouTube && !relayActive && state.ytBlockedUntil > now) {
      return { allowed: false, reason: 'youtube_blocked', overrideCap };
    }

    const cpuPct = state.metrics
      ? state.metrics.cpu_percent
      : ((state.stats.systemLoad ?? state.stats.lavalinkLoad ?? 0) * 100);
    if (cpuPct >= OVERRIDE_GUARDRAILS.maxCpuPercent) {
      return { allowed: false, reason: 'cpu_high', overrideCap };
    }
    if (state.metrics && state.metrics.ram_total_mb > 0 && state.metrics.ram_avail_mb < OVERRIDE_GUARDRAILS.minRamAvailMb) {
      return { allowed: false, reason: 'low_ram', overrideCap };
    }
    if (state.metrics && state.metrics.disk_total_gb > 0 && state.metrics.disk_avail_gb < OVERRIDE_GUARDRAILS.minDiskAvailGb) {
      return { allowed: false, reason: 'low_disk', overrideCap };
    }

    const sent = state.stats.frameSent ?? 0;
    const bad = (state.stats.frameDeficit ?? 0) + (state.stats.frameNulled ?? 0);
    const deficitRatio = sent > 0 ? bad / sent : 0;
    if (sent >= 50 && deficitRatio > OVERRIDE_GUARDRAILS.maxFrameDeficitRatio) {
      return { allowed: false, reason: 'frames_degraded', overrideCap };
    }

    const selfCount = options.currentNodeName === config.name ? 1 : 0;
    const effectivePlayers = Math.max(0, state.stats.playingPlayers - selfCount);
    if (effectivePlayers >= overrideCap) {
      return { allowed: false, reason: 'override_cap_reached', overrideCap };
    }

    return { allowed: true, overrideCap };
  }

  public scoreNode(
    state: NodeRuntimeState,
    options: { regionHint?: string | null; isYouTube?: boolean; excludeNodes?: Set<string>; now?: number } = {}
  ): NodeScoreBreakdown {
    const now = options.now ?? Date.now();
    const { config } = state;

    const relayActive = this.hasOnlineResidentialRelay();
    let ineligibleReason: string | undefined;
    if (options.excludeNodes?.has(config.name)) {
      ineligibleReason = 'excluded';
    } else if (!state.connected) {
      ineligibleReason = 'disconnected';
    } else if (options.isYouTube && !relayActive && state.ytBlockedUntil > now) {
      ineligibleReason = 'youtube_blocked';
    } else if (state.metrics && state.metrics.cpu_percent >= 90) {
      ineligibleReason = 'cpu_overloaded';
    } else if (state.metrics && state.metrics.ram_avail_mb < 512) {
      ineligibleReason = 'low_ram';
    } else if (state.metrics && state.metrics.disk_avail_gb < 1.5) {
      ineligibleReason = 'low_disk';
    } else if (state.stats.playingPlayers >= config.maxPlayers) {
      ineligibleReason = 'at_capacity';
    }

    // 1. Geo / RTT proximity (0..1)
    // When a user/voice region hint is known, prioritize true geographic proximity
    // over hub-relative agent RTT (otherwise the hub's own host always wins).
    const desiredRegion = normalizeRegionHint(options.regionHint);
    const geoScore = desiredRegion
      ? (REGION_DISTANCE_SCORE[desiredRegion]?.[config.region] ?? 0.5)
      : 0.7;
    const rttScore = state.agentRttMs === null
      ? 0.7
      : clamp01(1 - (state.agentRttMs - 5) / 350);
    const geoRtt = desiredRegion ? geoScore : (rttScore * 0.6 + geoScore * 0.4);

    // 2. CPU / RAM headroom (0..1)
    const cpuPct = state.metrics
      ? state.metrics.cpu_percent
      : ((state.stats.systemLoad ?? state.stats.lavalinkLoad ?? 0.1) * 100);
    const cpuScore = clamp01(1 - cpuPct / 100);
    const ramScore = state.metrics && state.metrics.ram_total_mb > 0
      ? clamp01(state.metrics.ram_avail_mb / state.metrics.ram_total_mb)
      : 0.75;
    const cpuRam = cpuScore * 0.7 + ramScore * 0.3;

    // 3. Player capacity headroom (0..1)
    const capRatio = config.maxPlayers > 0
      ? clamp01(1 - state.stats.playingPlayers / config.maxPlayers)
      : 0;
    const capacity = capRatio * clamp01(config.capacityWeight);

    // 4. Audio frame health (0..1)
    const sent = state.stats.frameSent ?? 0;
    const bad = (state.stats.frameDeficit ?? 0) + (state.stats.frameNulled ?? 0);
    const deficitRatio = sent > 0 ? clamp01(bad / sent) : 0;
    const audioHealth = clamp01(1 - deficitRatio * 4);

    // 5. Delivery latency EWMA (0..1)
    const delivery = state.deliveryLatencyMs === null
      ? 0.75
      : clamp01(1 - (state.deliveryLatencyMs - 50) / 2450);

    // Residential fallback bonus only when relay is unavailable and a datacenter node is YT-blocked
    const residentialBonus =
      options.isYouTube && !relayActive && config.isResidential && this.isAnyDatacenterYouTubeBlocked(now)
        ? 45
        : 0;

    const w = desiredRegion ? GEO_WEIGHTS : WEIGHTS;
    const rawScore = !state.connected
      ? 0
      : 100 * (
        (desiredRegion ? GEO_WEIGHTS.geo : WEIGHTS.geoRtt) * geoRtt +
        w.cpuRam * cpuRam +
        w.capacity * capacity +
        w.audioHealth * audioHealth +
        w.delivery * delivery
      ) + residentialBonus;

    return {
      name: config.name,
      eligible: !ineligibleReason,
      ineligibleReason,
      score: Math.round(Math.min(100, rawScore) * 10) / 10,
      geoRtt: Math.round(geoRtt * 100) / 100,
      cpuRam: Math.round(cpuRam * 100) / 100,
      capacity: Math.round(capacity * 100) / 100,
      audioHealth: Math.round(audioHealth * 100) / 100,
      delivery: Math.round(delivery * 100) / 100,
      residentialBonus,
    };
  }

  public rankNodes(
    options: { regionHint?: string | null; isYouTube?: boolean; excludeNodes?: Set<string>; now?: number } = {}
  ): NodeScoreBreakdown[] {
    const scores = [...this.states.values()].map((s) => this.scoreNode(s, options));
    return scores.sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      return b.score - a.score;
    });
  }

  public selectNode(options: SelectNodeOptions): string | null {
    const now = Date.now();
    // Manual override (guarded so an intentional pin never overloads a stressed node)
    let bypassedOverrideName: string | null = null;
    if (options.preferOverride !== false) {
      const overrideName = this.guildOverrides.get(options.guildId);
      if (overrideName && !options.excludeNodes?.has(overrideName)) {
        const target = this.states.get(overrideName);
        if (target) {
          const currentName = this.guildAssignments.get(options.guildId) ?? null;
          const check = this.checkOverrideEligibility(target, {
            isYouTube: options.isYouTube,
            excludeNodes: options.excludeNodes,
            currentNodeName: currentName,
            now,
          });
          if (check.allowed) {
            this.guildAssignments.set(options.guildId, overrideName);
            return overrideName;
          }
          bypassedOverrideName = overrideName;
          console.warn(
            `[NodeRouter] Override ${overrideName} for guild ${options.guildId} bypassed (${check.reason}); using dynamic routing`
          );
        }
      }
    }

    // Sticky session: keep guild pinned to its current healthy node
    if (options.preferSticky !== false) {
      const currentName = this.guildAssignments.get(options.guildId);
      if (currentName && currentName !== bypassedOverrideName && !options.excludeNodes?.has(currentName)) {
        const current = this.states.get(currentName);
        if (current) {
          const check = this.scoreNode(current, {
            regionHint: options.regionHint,
            isYouTube: options.isYouTube,
            excludeNodes: options.excludeNodes,
            now,
          });
          if (check.eligible) {
            return currentName;
          }
        }
      }
    }

    const effectiveExcludes = bypassedOverrideName
      ? new Set([...(options.excludeNodes ?? []), bypassedOverrideName])
      : options.excludeNodes;

    const ranked = this.rankNodes({
      regionHint: options.regionHint,
      isYouTube: options.isYouTube,
      excludeNodes: effectiveExcludes,
      now,
    });

    const eligible = ranked.find((r) => r.eligible);
    if (eligible) {
      this.guildAssignments.set(options.guildId, eligible.name);
      return eligible.name;
    }

    // Graceful fallback: any connected non-excluded node (including bypassed override only if nothing else exists)
    const fallbackRanked = bypassedOverrideName
      ? this.rankNodes({
          regionHint: options.regionHint,
          isYouTube: options.isYouTube,
          excludeNodes: options.excludeNodes,
          now,
        })
      : ranked;
    const fallback = fallbackRanked.find((r) => {
      const st = this.states.get(r.name);
      return Boolean(st?.connected && !options.excludeNodes?.has(r.name));
    });
    if (fallback) {
      this.guildAssignments.set(options.guildId, fallback.name);
      return fallback.name;
    }
    return null;
  }

  public getSnapshot(now = Date.now()): ClusterSnapshotNode[] {
    const relayActive = this.hasOnlineResidentialRelay();
    return [...this.states.values()].map((state) => {
      const breakdown = this.scoreNode(state, { now });
      const sent = state.stats.frameSent ?? 0;
      const bad = (state.stats.frameDeficit ?? 0) + (state.stats.frameNulled ?? 0);
      return {
        name: state.config.name,
        label: state.config.label,
        region: state.config.region,
        country: state.metrics?.country || state.config.country,
        location: state.metrics?.location || state.config.location,
        data_center: state.metrics?.data_center || state.config.dataCenter,
        architecture: state.metrics?.architecture || 'unknown',
        connected: state.connected,
        online: state.connected || state.agentOnline,
        is_residential: Boolean(state.config.isResidential),
        score: breakdown.score,
        cpu_percent: state.metrics
          ? state.metrics.cpu_percent
          : Math.round((state.stats.systemLoad ?? 0) * 1000) / 10,
        load_1m: state.metrics?.load_1m ?? 0,
        ram_avail_mb: state.metrics?.ram_avail_mb ?? 0,
        ram_total_mb: state.metrics?.ram_total_mb ?? 0,
        disk_avail_gb: state.metrics?.disk_avail_gb ?? 0,
        active_players: state.stats.playingPlayers,
        max_players: state.config.maxPlayers,
        rtt_ms: state.agentRttMs,
        delivery_ms: state.deliveryLatencyMs,
        frame_deficit_ratio: sent > 0 ? Math.round((bad / sent) * 1000) / 1000 : 0,
        yt_blocked: relayActive ? false : state.ytBlockedUntil > now,
        uptime_s: state.metrics?.uptime_s ?? 0,
      };
    });
  }

  public getAssignmentsObject(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [guildId, nodeName] of this.guildAssignments.entries()) {
      out[guildId] = nodeName;
    }
    return out;
  }

  public async pollAllAgents(): Promise<void> {
    await Promise.all(
      [...this.states.values()].map(async (state) => {
        if (!state.config.agentUrl) return;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2500);
        const start = performance.now();
        try {
          const res = await fetch(state.config.agentUrl, {
            headers: this.agentToken ? { 'X-Node-Token': this.agentToken } : undefined,
            signal: controller.signal,
          });
          const elapsed = Math.round(performance.now() - start);
          if (!res.ok) {
            state.agentOnline = false;
            return;
          }
          const metrics = (await res.json()) as AgentMetrics;
          state.metrics = metrics;
          state.agentOnline = true;
          state.agentRttMs = state.agentRttMs === null
            ? elapsed
            : Math.round(state.agentRttMs * 0.6 + elapsed * 0.4);
          state.lastUpdated = Date.now();
        } catch {
          state.agentOnline = false;
        } finally {
          clearTimeout(timeout);
        }
      })
    );

    if (this.publishCallback) {
      try {
        await this.publishCallback(this.getSnapshot(), this.getAssignmentsObject());
      } catch {
        // Non-fatal telemetry publish failure
      }
    }
  }
}
