/**
 * Hybrid Audio Cache Relay Service.
 * Fetches YouTube audio bytes on demand via the residential relay node (in-home)
 * without writing to its SD card, then stores them on the target VPS audio node's
 * SSD so Lavalink streams `local:/cache/audio/...` directly from its own uplink.
 */

import { createHash } from 'node:crypto';
import type { ClusterNodeConfig } from '../music/NodeRouter';
import type { QueueTrack } from '../types';

const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ALLOWED_EXTS = new Set(['webm', 'm4a', 'opus', 'ogg', 'mp3', 'flac']);
const MAX_RELAY_BYTES = 60 * 1024 * 1024;

function toAgentBase(agentUrl?: string): string | null {
  if (!agentUrl) return null;
  return agentUrl.replace(/\/metrics\/?$/, '').replace(/\/+$/, '');
}

export function extractYouTubeVideoId(track: Pick<QueueTrack, 'source' | 'identifier' | 'url'>): string | null {
  if (track.identifier && YT_ID_RE.test(track.identifier.trim())) {
    if (!track.source || track.source === 'youtube') {
      return track.identifier.trim();
    }
  }
  if (track.url) {
    try {
      const parsed = new URL(track.url);
      const host = parsed.hostname.toLowerCase();
      if (host === 'youtu.be') {
        const id = parsed.pathname.split('/').filter(Boolean)[0] || '';
        return YT_ID_RE.test(id) ? id : null;
      }
      if (host.endsWith('youtube.com')) {
        const v = parsed.searchParams.get('v') || '';
        if (YT_ID_RE.test(v)) return v;
        const parts = parsed.pathname.split('/').filter(Boolean);
        if ((parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') && parts[1] && YT_ID_RE.test(parts[1])) {
          return parts[1];
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function relayKeyForVideoId(videoId: string): string {
  return createHash('sha256').update(`yt:${videoId}`).digest('hex').slice(0, 32);
}

export class AudioRelayService {
  private readonly nodeConfigs = new Map<string, ClusterNodeConfig>();
  private readonly agentToken: string;
  private readonly inFlight = new Map<string, Promise<string | null>>();

  constructor(configs: ClusterNodeConfig[], agentToken = '') {
    this.agentToken = agentToken;
    for (const cfg of configs) {
      this.nodeConfigs.set(cfg.name, cfg);
    }
  }

  public isEnabled(): boolean {
    if (!this.agentToken) return false;
    return this.getRelayBase() !== null;
  }

  public isResidentialNode(nodeName: string): boolean {
    return Boolean(this.nodeConfigs.get(nodeName)?.isResidential);
  }

  public hasCacheAgent(nodeName: string): boolean {
    const cfg = this.nodeConfigs.get(nodeName);
    return Boolean(cfg && !cfg.isResidential && toAgentBase(cfg.agentUrl) && this.agentToken);
  }

  private getRelayBase(): string | null {
    for (const cfg of this.nodeConfigs.values()) {
      if (cfg.isResidential) {
        const base = toAgentBase(cfg.agentUrl);
        if (base) return base;
      }
    }
    return null;
  }

  private getTargetBase(nodeName: string): string | null {
    const cfg = this.nodeConfigs.get(nodeName);
    if (!cfg || cfg.isResidential) return null;
    return toAgentBase(cfg.agentUrl);
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'X-Node-Token': this.agentToken,
      ...extra,
    };
  }

  public async checkNodeCache(nodeName: string, videoId: string): Promise<string | null> {
    const base = this.getTargetBase(nodeName);
    if (!base || !YT_ID_RE.test(videoId)) return null;
    const key = relayKeyForVideoId(videoId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`${base}/cache/${key}`, {
        headers: this.headers(),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { exists?: boolean; path?: string };
      return body.exists && body.path ? body.path : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  public async ensureCachedOnNode(nodeName: string, videoId: string): Promise<string | null> {
    if (!YT_ID_RE.test(videoId)) return null;
    const targetBase = this.getTargetBase(nodeName);
    const relayBase = this.getRelayBase();
    if (!targetBase || !relayBase || !this.agentToken) return null;

    const existing = await this.checkNodeCache(nodeName, videoId);
    if (existing) return existing;

    const key = relayKeyForVideoId(videoId);
    const flightKey = `${nodeName}:${key}`;
    const current = this.inFlight.get(flightKey);
    if (current) return current;

    const promise = this.fetchAndUpload(nodeName, videoId, key, relayBase, targetBase)
      .finally(() => {
        this.inFlight.delete(flightKey);
      });
    this.inFlight.set(flightKey, promise);
    return promise;
  }

  private async fetchAndUpload(
    nodeName: string,
    videoId: string,
    key: string,
    relayBase: string,
    targetBase: string
  ): Promise<string | null> {
    const fetchController = new AbortController();
    const fetchTimer = setTimeout(() => fetchController.abort(), 60_000);
    let audioBytes: Buffer;
    let ext = 'webm';
    try {
      console.log(`[AudioRelay] Fetching yt:${videoId} via residential relay for node ${nodeName}`);
      const res = await fetch(`${relayBase}/fetch?id=${encodeURIComponent(videoId)}`, {
        method: 'POST',
        headers: this.headers(),
        signal: fetchController.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.warn(`[AudioRelay] Relay fetch failed for yt:${videoId} (${res.status}): ${errText.slice(0, 200)}`);
        return null;
      }
      const headerExt = (res.headers.get('X-Audio-Ext') || 'webm').toLowerCase().trim();
      ext = ALLOWED_EXTS.has(headerExt) ? headerExt : 'webm';
      const declaredLen = Number(res.headers.get('Content-Length') || '0');
      if (declaredLen > MAX_RELAY_BYTES) {
        console.warn(`[AudioRelay] Skipping yt:${videoId}: file too large (${declaredLen} bytes)`);
        return null;
      }
      const arrayBuf = await res.arrayBuffer();
      audioBytes = Buffer.from(arrayBuf);
      if (audioBytes.length === 0 || audioBytes.length > MAX_RELAY_BYTES) {
        return null;
      }
    } catch (error) {
      console.warn(`[AudioRelay] Relay fetch error for yt:${videoId}:`, error);
      return null;
    } finally {
      clearTimeout(fetchTimer);
    }

    const putController = new AbortController();
    const putTimer = setTimeout(() => putController.abort(), 45_000);
    try {
      const putRes = await fetch(`${targetBase}/cache/${key}?ext=${encodeURIComponent(ext)}`, {
        method: 'PUT',
        headers: this.headers({
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(audioBytes.length),
        }),
        body: new Uint8Array(audioBytes),
        signal: putController.signal,
      });
      if (!putRes.ok) {
        const errText = await putRes.text().catch(() => '');
        console.warn(`[AudioRelay] Upload to ${nodeName} failed (${putRes.status}): ${errText.slice(0, 200)}`);
        return null;
      }
      const body = (await putRes.json()) as { ok?: boolean; path?: string };
      if (body.ok && body.path) {
        console.log(`[AudioRelay] Cached yt:${videoId} on ${nodeName} (${Math.round(audioBytes.length / 1024)} KB) -> ${body.path}`);
        return body.path;
      }
      return null;
    } catch (error) {
      console.warn(`[AudioRelay] Upload error to ${nodeName} for yt:${videoId}:`, error);
      return null;
    } finally {
      clearTimeout(putTimer);
    }
  }

  public async deleteNodeCache(nodeName: string, videoId: string): Promise<void> {
    const base = this.getTargetBase(nodeName);
    if (!base || !YT_ID_RE.test(videoId)) return;
    const key = relayKeyForVideoId(videoId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      await fetch(`${base}/cache/${key}`, {
        method: 'DELETE',
        headers: this.headers(),
        signal: controller.signal,
      });
    } catch {
      // Best-effort cleanup
    } finally {
      clearTimeout(timer);
    }
  }
}
