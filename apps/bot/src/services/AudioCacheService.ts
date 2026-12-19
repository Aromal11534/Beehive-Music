/**
 * Audio Cache Service — pre-downloads queued tracks to shared local storage
 * so Lavalink can stream directly from disk/RAM cache without network stalls.
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
} from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { QueueTrack } from '../types';

const execFileAsync = promisify(execFile);

const YOUTUBE_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
const ALLOWED_AUDIO_EXTENSIONS = ['webm', 'm4a', 'opus', 'ogg', 'mp3', 'flac', 'wav'] as const;
const MAX_DOWNLOAD_FILE_SIZE = '80M';
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_FILES = 120;
const DEFAULT_MAX_BYTES = 1536 * 1024 * 1024; // 1.5 GiB

export interface AudioCacheTarget {
  key: string;
  sourceUrl: string;
}

export type AudioDownloader = (target: AudioCacheTarget, tempPrefixPath: string) => Promise<void>;

export interface AudioCacheOptions {
  cacheDir: string;
  maxFiles?: number;
  maxBytes?: number;
  downloadTimeoutMs?: number;
  ytDlpBin?: string;
  nodeBin?: string;
  downloader?: AudioDownloader;
}

export function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (!host.includes('.')) return true;
  if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4Match) return false;
  const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

export function extractYouTubeVideoId(track: Pick<QueueTrack, 'identifier' | 'url' | 'source'>): string | null {
  if (track.identifier && YOUTUBE_VIDEO_ID_RE.test(track.identifier) && (!track.url || !track.url.includes('spotify'))) {
    if (track.source === 'youtube' || track.source === 'youtube_music' || !track.url || track.url.includes('youtu')) {
      return track.identifier;
    }
  }
  if (!track.url) return null;
  try {
    const parsed = new URL(track.url);
    const host = parsed.hostname.toLowerCase();
    if (!YOUTUBE_HOSTS.has(host)) return null;
    if (host === 'youtu.be') {
      const candidate = parsed.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
      return YOUTUBE_VIDEO_ID_RE.test(candidate) ? candidate : null;
    }
    const vParam = parsed.searchParams.get('v');
    if (vParam && YOUTUBE_VIDEO_ID_RE.test(vParam)) return vParam;
    const segments = parsed.pathname.split('/').filter(Boolean);
    if ((segments[0] === 'shorts' || segments[0] === 'embed' || segments[0] === 'live') && segments[1]) {
      return YOUTUBE_VIDEO_ID_RE.test(segments[1]) ? segments[1] : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function getAudioCacheTarget(track: Pick<QueueTrack, 'identifier' | 'url' | 'source'>): AudioCacheTarget | null {
  const youtubeId = extractYouTubeVideoId(track);
  if (youtubeId) {
    return {
      key: `yt_${youtubeId}`,
      sourceUrl: `https://www.youtube.com/watch?v=${youtubeId}`,
    };
  }
  if (!track.url || track.source === 'spotify' || track.source === 'local') {
    return null;
  }
  try {
    const parsed = new URL(track.url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (isPrivateOrLocalHostname(parsed.hostname)) return null;
    if (parsed.hostname.toLowerCase().includes('spotify.com')) return null;
    const digest = createHash('sha256').update(parsed.toString()).digest('hex').slice(0, 24);
    return {
      key: `url_${digest}`,
      sourceUrl: parsed.toString(),
    };
  } catch {
    return null;
  }
}

export class AudioCacheService {
  private readonly cacheDir: string;
  private readonly maxFiles: number;
  private readonly maxBytes: number;
  private readonly downloadTimeoutMs: number;
  private readonly ytDlpBin: string;
  private readonly nodeBin: string;
  private readonly downloader?: AudioDownloader;
  private readonly inFlight = new Map<string, Promise<string | null>>();
  private readonly progressListeners = new Map<string, Set<(percent: number) => void>>();
  private readonly activeFiles = new Set<string>();
  private initialized = false;

  constructor(options: AudioCacheOptions) {
    this.cacheDir = options.cacheDir ? path.resolve(options.cacheDir) : '';
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    this.ytDlpBin = options.ytDlpBin || 'yt-dlp';
    this.nodeBin = options.nodeBin || process.execPath;
    this.downloader = options.downloader;
  }

  public isEnabled(): boolean {
    return this.cacheDir.length > 0;
  }

  public hasFile(filePath: string | undefined | null): boolean {
    if (!this.isEnabled() || !filePath) return false;
    try {
      const resolved = path.resolve(filePath);
      if (!resolved.startsWith(`${this.cacheDir}${path.sep}`)) return false;
      const stat = statSync(resolved);
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  }

  public markInUse(filePath: string, inUse: boolean): void {
    if (!filePath) return;
    if (inUse) this.activeFiles.add(filePath);
    else this.activeFiles.delete(filePath);
  }

  public removeFile(filePath: string | undefined | null): void {
    if (!this.isEnabled() || !filePath) return;
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(`${this.cacheDir}${path.sep}`)) return;
    this.activeFiles.delete(resolved);
    try {
      unlinkSync(resolved);
    } catch {
      // Ignore already-deleted files
    }
  }

  public findCachedFile(track: Pick<QueueTrack, 'identifier' | 'url' | 'source'>): string | null {
    if (!this.isEnabled()) return null;
    this.ensureInitialized();
    const target = getAudioCacheTarget(track);
    if (!target) return null;

    for (const ext of ALLOWED_AUDIO_EXTENSIONS) {
      const candidate = path.join(this.cacheDir, `${target.key}.${ext}`);
      try {
        const stat = statSync(candidate);
        if (stat.isFile() && stat.size > 0) {
          this.touchQuietly(candidate);
          return candidate;
        }
      } catch {
        // Extension not present
      }
    }
    return null;
  }

  public async ensureCached(
    track: Pick<QueueTrack, 'identifier' | 'url' | 'source'>,
    onProgress?: (percent: number) => void
  ): Promise<string | null> {
    if (!this.isEnabled()) return null;
    this.ensureInitialized();
    const existing = this.findCachedFile(track);
    if (existing) {
      onProgress?.(100);
      return existing;
    }

    const target = getAudioCacheTarget(track);
    if (!target) return null;

    let listeners = this.progressListeners.get(target.key);
    if (onProgress) {
      if (!listeners) {
        listeners = new Set();
        this.progressListeners.set(target.key, listeners);
      }
      listeners.add(onProgress);
    }

    const active = this.inFlight.get(target.key);
    if (active) {
      return active.finally(() => {
        if (onProgress) this.progressListeners.get(target.key)?.delete(onProgress);
      });
    }

    const emitProgress = (percent: number) => {
      const registered = this.progressListeners.get(target.key);
      if (!registered) return;
      for (const listener of registered) {
        try {
          listener(percent);
        } catch {
          // Ignore progress listener errors
        }
      }
    };

    const promise = this.downloadToCache(target, emitProgress).finally(() => {
      if (this.inFlight.get(target.key) === promise) {
        this.inFlight.delete(target.key);
      }
      this.progressListeners.delete(target.key);
    });
    this.inFlight.set(target.key, promise);
    return promise;
  }

  private ensureInitialized(): void {
    if (this.initialized || !this.isEnabled()) return;
    this.initialized = true;
    mkdirSync(this.cacheDir, { recursive: true, mode: 0o755 });
    try {
      chmodSync(this.cacheDir, 0o755);
    } catch {
      // Ignore if mount restricts chmod
    }
    this.cleanTempFiles();
    this.pruneIfNeeded();
  }

  private cleanTempFiles(): void {
    try {
      for (const name of readdirSync(this.cacheDir)) {
        if (name.includes('.tmp.') || name.endsWith('.part') || name.endsWith('.ytdl')) {
          try {
            unlinkSync(path.join(this.cacheDir, name));
          } catch {
            // Best-effort cleanup
          }
        }
      }
    } catch {
      // Ignore unreadable directory during init
    }
  }

  private touchQuietly(filePath: string): void {
    try {
      const now = new Date();
      utimesSync(filePath, now, now);
    } catch {
      // Non-fatal on read-only or concurrent unlink
    }
  }

  private async downloadToCache(
    target: AudioCacheTarget,
    onProgress?: (percent: number) => void
  ): Promise<string | null> {
    const tempId = `${target.key}.tmp.${process.pid}.${Date.now()}`;
    const tempPrefix = path.join(this.cacheDir, tempId);

    try {
      this.pruneIfNeeded();
      if (this.downloader) {
        await this.downloader(target, tempPrefix);
      } else {
        await this.runYtDlp(target.sourceUrl, tempPrefix, onProgress);
      }

      const downloadedName = readdirSync(this.cacheDir).find(
        (name) => name.startsWith(`${tempId}.`) && !name.endsWith('.part') && !name.endsWith('.ytdl')
      );
      if (!downloadedName) return null;

      const downloadedPath = path.join(this.cacheDir, downloadedName);
      const ext = path.extname(downloadedName).slice(1).toLowerCase();
      if (!ALLOWED_AUDIO_EXTENSIONS.includes(ext as (typeof ALLOWED_AUDIO_EXTENSIONS)[number])) {
        unlinkSync(downloadedPath);
        return null;
      }

      const stat = statSync(downloadedPath);
      if (!stat.isFile() || stat.size <= 0) {
        unlinkSync(downloadedPath);
        return null;
      }

      const finalPath = path.join(this.cacheDir, `${target.key}.${ext}`);
      try {
        chmodSync(downloadedPath, 0o644);
      } catch {
        // Non-fatal if filesystem ignores chmod
      }
      renameSync(downloadedPath, finalPath);
      this.touchQuietly(finalPath);
      this.pruneIfNeeded();
      onProgress?.(100);
      return finalPath;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[AudioCache] Failed to pre-download ${target.key}: ${message}`);
      return null;
    } finally {
      try {
        for (const name of readdirSync(this.cacheDir)) {
          if (name.startsWith(`${tempId}.`)) {
            unlinkSync(path.join(this.cacheDir, name));
          }
        }
      } catch {
        // Ignore cleanup failures
      }
    }
  }

  private async runYtDlp(
    sourceUrl: string,
    tempPrefix: string,
    onProgress?: (percent: number) => void
  ): Promise<void> {
    const args = [
      '--ignore-config',
      '-4',
      '--no-playlist',
      '--newline',
      '--progress',
      '--no-warnings',
      '--no-part',
      '--max-filesize', MAX_DOWNLOAD_FILE_SIZE,
      '--socket-timeout', '15',
      '--retries', '2',
      '--js-runtimes', `node:${this.nodeBin}`,
      '-f', 'bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio',
      '-o', `${tempPrefix}.%(ext)s`,
      '--',
      sourceUrl,
    ];

    if (!onProgress) {
      await execFileAsync(this.ytDlpBin, args, {
        timeout: this.downloadTimeoutMs,
        maxBuffer: 1024 * 1024,
      });
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.ytDlpBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderrTail = '';
      let lastPercent = -1;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`yt-dlp timed out after ${this.downloadTimeoutMs}ms`));
      }, this.downloadTimeoutMs);

      const parseChunk = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        for (const match of text.matchAll(/(\d{1,3}(?:\.\d+)?)%/g)) {
          const pct = Math.max(0, Math.min(100, Math.round(Number(match[1]))));
          if (!Number.isNaN(pct) && pct > lastPercent) {
            lastPercent = pct;
            onProgress(pct);
          }
        }
      };

      child.stdout.on('data', parseChunk);
      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-1024);
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(stderrTail.trim() || `yt-dlp exited with code ${code}`));
      });
    });
  }

  private pruneIfNeeded(): void {
    if (!this.isEnabled()) return;
    try {
      const entries: { fullPath: string; size: number; mtimeMs: number }[] = [];
      let totalBytes = 0;

      for (const name of readdirSync(this.cacheDir)) {
        if (name.includes('.tmp.') || name.endsWith('.part') || name.endsWith('.ytdl')) continue;
        const fullPath = path.join(this.cacheDir, name);
        try {
          const stat = statSync(fullPath);
          if (!stat.isFile()) continue;
          entries.push({ fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
          totalBytes += stat.size;
        } catch {
          // Skip transient file
        }
      }

      if (entries.length <= this.maxFiles && totalBytes <= this.maxBytes) return;

      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let remainingCount = entries.length;
      for (const entry of entries) {
        if (remainingCount <= this.maxFiles && totalBytes <= this.maxBytes) break;
        if (this.activeFiles.has(entry.fullPath)) continue;
        if (!existsSync(entry.fullPath)) continue;
        try {
          unlinkSync(entry.fullPath);
          remainingCount--;
          totalBytes -= entry.size;
        } catch {
          // Skip locked file
        }
      }
    } catch {
      // Ignore pruning errors
    }
  }
}
