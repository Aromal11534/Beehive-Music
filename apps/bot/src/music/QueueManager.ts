/**
 * Queue Manager — per-guild queue with loop, shuffle, history
 */

import { QueueTrack, LoopMode, FilterPreset } from '../types';

const MAX_HISTORY = 100;

export interface QueueSnapshot {
  version: 1;
  tracks: QueueTrack[];
  history: QueueTrack[];
  current: QueueTrack | null;
  loopMode: LoopMode;
  autoplay?: boolean;
  preloadMode?: boolean;
  volume: number;
  savedAt: string;
}

export class QueueManager {
  public tracks: QueueTrack[] = [];
  public history: QueueTrack[] = [];
  public current: QueueTrack | null = null;
  public loopMode: LoopMode = 'off';
  public autoplay: boolean = false;
  public preloadMode: boolean = true;
  public activeFilter: FilterPreset = 'off';
  public volume: number = 80;
  public maxSize: number = 500;
  private nextQueueId = 1;

  private withQueueId(track: QueueTrack): QueueTrack {
    if (track.queueId) return track;
    return { ...track, queueId: `q-${Date.now()}-${this.nextQueueId++}` };
  }

  static fromSnapshot(snapshot: QueueSnapshot): QueueManager {
    const queue = new QueueManager();
    queue.loopMode = snapshot.loopMode;
    queue.autoplay = Boolean(snapshot.autoplay);
    queue.preloadMode = snapshot.preloadMode ?? true;
    queue.volume = snapshot.volume;
    queue.history = snapshot.history.slice(-MAX_HISTORY).map((track) => queue.withQueueId(track));

    const restoredTracks = snapshot.current
      ? [snapshot.current, ...snapshot.tracks]
      : snapshot.tracks;
    queue.tracks = restoredTracks.map((track) => queue.withQueueId(track));
    queue.current = null;
    return queue;
  }

  add(track: QueueTrack): boolean {
    if (this.tracks.length >= this.maxSize) return false;
    this.tracks.push(this.withQueueId(track));
    return true;
  }

  addNext(track: QueueTrack): void {
    if (this.tracks.length >= this.maxSize) this.tracks.pop();
    this.tracks.unshift(this.withQueueId(track));
  }

  addMany(tracks: QueueTrack[]): number {
    if (tracks.length > this.maxSize - this.tracks.length) return 0;
    this.tracks.push(...tracks.map((track) => this.withQueueId(track)));
    return tracks.length;
  }

  next(ignoreTrackLoop = false): QueueTrack | null {
    if (!ignoreTrackLoop && this.loopMode === 'track' && this.current) {
      return this.current;
    }

    return this.advance([]);
  }

  private advance(skipped: QueueTrack[]): QueueTrack | null {
    if (this.current) skipped.unshift(this.withQueueId(this.current));
    this.history.push(...skipped);
    if (this.history.length > MAX_HISTORY) {
      this.history.splice(0, this.history.length - MAX_HISTORY);
    }
    if (this.loopMode === 'queue') this.tracks.push(...skipped);
    this.current = this.tracks.shift() ?? null;
    return this.current;
  }

  previous(): QueueTrack | null {
    const prev = this.history.pop();
    if (!prev) return null;

    // In queue loop mode the previous entry can already be queued for replay.
    const isPrevious = (track: QueueTrack) =>
      track === prev || (prev.queueId !== undefined && track.queueId === prev.queueId);
    const queuedIndex = this.tracks.findIndex(isPrevious);
    if (queuedIndex >= 0) this.tracks.splice(queuedIndex, 1);
    if (this.current && !isPrevious(this.current)) this.tracks.unshift(this.withQueueId(this.current));
    this.current = prev;
    return prev;
  }

  private matchesEntry(index: number, expectedId?: string): boolean {
    const track = this.tracks[index];
    return track !== undefined && (expectedId === undefined || track.queueId === expectedId);
  }

  remove(index: number, expectedId?: string): QueueTrack | null {
    if (!this.matchesEntry(index, expectedId)) return null;
    return this.tracks.splice(index, 1)[0] || null;
  }

  move(from: number, to: number, sourceId?: string, targetId?: string): boolean {
    if (!this.matchesEntry(from, sourceId) || !this.matchesEntry(to, targetId)) return false;
    const [track] = this.tracks.splice(from, 1);
    this.tracks.splice(to, 0, track);
    return true;
  }

  jump(index: number, expectedId?: string): QueueTrack | null {
    if (!this.matchesEntry(index, expectedId)) return null;
    return this.advance(this.tracks.splice(0, index));
  }

  shuffle(): void {
    for (let i = this.tracks.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.tracks[i], this.tracks[j]] = [this.tracks[j], this.tracks[i]];
    }
  }

  clear(): void {
    this.tracks = [];
  }

  removeDuplicates(): number {
    const seen = new Set<string>();
    const deduped: QueueTrack[] = [];
    for (const track of this.tracks) {
      const key = track.identifier
        ? `${track.source}:${track.identifier}`
        : (track.url || track.title.trim().toLowerCase());
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(track);
    }
    const removed = this.tracks.length - deduped.length;
    this.tracks = deduped;
    return removed;
  }

  reset(): void {
    this.tracks = [];
    this.history = [];
    this.current = null;
    this.activeFilter = 'off';
  }

  toSnapshot(): QueueSnapshot {
    return {
      version: 1,
      tracks: this.tracks,
      history: this.history,
      current: this.current,
      loopMode: this.loopMode,
      autoplay: this.autoplay,
      preloadMode: this.preloadMode,
      volume: this.volume,
      savedAt: new Date().toISOString(),
    };
  }

  get length(): number {
    return this.tracks.length;
  }

  get isEmpty(): boolean {
    return this.tracks.length === 0;
  }

  get totalDuration(): number {
    return this.tracks.reduce((acc, t) => acc + (t.duration || 0), 0);
  }

  toJSON(): Array<QueueTrack & { position: number }> {
    return this.tracks.map((t, i) => ({ ...t, position: i }));
  }
}
