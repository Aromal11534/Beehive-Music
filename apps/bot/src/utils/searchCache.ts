import type { Track } from 'shoukaku';

interface SearchSession {
  tracks: Track[];
  expiresAt: number;
}

const TTL_MS = 5 * 60 * 1000;
const MAX_SESSIONS = 200;

class SearchCache {
  private readonly sessions = new Map<string, SearchSession>();
  private counter = 0;

  save(tracks: Track[]): string {
    this.prune();
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey) this.sessions.delete(oldestKey);
    }
    const id = `${Date.now().toString(36)}-${(++this.counter).toString(36)}`;
    this.sessions.set(id, {
      tracks: tracks.slice(0, 10),
      expiresAt: Date.now() + TTL_MS,
    });
    return id;
  }

  getTrack(sessionId: string, index: number): Track | null {
    this.prune();
    const session = this.sessions.get(sessionId);
    if (!session || session.expiresAt <= Date.now()) {
      this.sessions.delete(sessionId);
      return null;
    }
    return session.tracks[index] ?? null;
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      if (session.expiresAt <= now) {
        this.sessions.delete(id);
      }
    }
  }
}

export const searchCache = new SearchCache();
