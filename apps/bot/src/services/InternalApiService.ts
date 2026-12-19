/**
 * Internal API service — communicates with Beehive FastAPI backend over Docker network.
 */

import { config } from '../config';
import { QueueTrack } from '../types';

export interface InternalGuildSettings {
  id: number;
  guild_id: number;
  default_text_channel_id: string | null;
  default_voice_channel_id: string | null;
  dj_role_id: string | null;
  autoplay_enabled: boolean;
  default_volume: number;
  loop_mode: 'off' | 'track' | 'queue';
  max_queue_size: number | null;
  max_song_duration: number | null;
  restricted_mode: boolean;
}

export interface InternalFavorite {
  id: number;
  track_title: string;
  track_author: string | null;
  track_url: string;
  track_identifier: string | null;
  source: string | null;
  duration_ms: number | null;
  artwork_url: string | null;
}

export interface InternalPlaylistSummary {
  id: number;
  name: string;
  playlist_type: string;
  track_count: number;
}

export interface InternalPlaylistTrack {
  position: number;
  track_title: string;
  track_author: string | null;
  track_url: string;
  track_identifier: string | null;
  source: string | null;
  duration_ms: number | null;
  artwork_url: string | null;
}

export class InternalApiError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class InternalApiService {
  private readonly guildSettingsCache = new Map<string, { data: InternalGuildSettings; fetchedAt: number }>();

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!config.internalApiToken) {
      throw new InternalApiError(503, 'Internal API authentication is not configured.');
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.internalApiToken}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers as Record<string, string> | undefined),
    };
    const response = await fetch(`${config.apiBaseUrl}/api/v1/internal/discord${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      let detail = `Request failed (${response.status})`;
      try {
        const err = (await response.json()) as { detail?: unknown; message?: unknown };
        if (typeof err.detail === 'string') detail = err.detail;
        else if (typeof err.message === 'string') detail = err.message;
      } catch {
        // Use HTTP status fallback
      }
      throw new InternalApiError(response.status, detail);
    }
    return response.json() as Promise<T>;
  }

  async getGuildSettings(discordGuildId: string, useCache = true): Promise<InternalGuildSettings | null> {
    if (useCache) {
      const cached = this.guildSettingsCache.get(discordGuildId);
      if (cached && Date.now() - cached.fetchedAt < 30_000) {
        return cached.data;
      }
    }
    try {
      const data = await this.request<InternalGuildSettings>(`/guilds/${encodeURIComponent(discordGuildId)}/settings`);
      this.guildSettingsCache.set(discordGuildId, { data, fetchedAt: Date.now() });
      return data;
    } catch {
      return null;
    }
  }

  async updateGuildSettings(
    discordGuildId: string,
    patch: Partial<{
      default_text_channel_id: string | null;
      autoplay_enabled: boolean;
      default_volume: number;
      loop_mode: 'off' | 'track' | 'queue';
    }>
  ): Promise<InternalGuildSettings> {
    const updated = await this.request<InternalGuildSettings>(
      `/guilds/${encodeURIComponent(discordGuildId)}/settings`,
      { method: 'PATCH', body: JSON.stringify(patch) }
    );
    this.guildSettingsCache.set(discordGuildId, { data: updated, fetchedAt: Date.now() });
    return updated;
  }

  private serializeTrack(track: QueueTrack) {
    return {
      track_title: track.title,
      track_author: track.author || 'Unknown Artist',
      track_url: track.url || track.identifier,
      track_identifier: track.identifier || null,
      source: track.source || 'youtube',
      duration_ms: track.duration || 0,
      artwork_url: track.artworkUrl || null,
    };
  }

  async listFavorites(discordId: string): Promise<InternalFavorite[]> {
    return this.request<InternalFavorite[]>(`/users/${encodeURIComponent(discordId)}/favorites`);
  }

  async addFavorite(discordId: string, track: QueueTrack): Promise<InternalFavorite> {
    return this.request<InternalFavorite>(
      `/users/${encodeURIComponent(discordId)}/favorites`,
      { method: 'POST', body: JSON.stringify(this.serializeTrack(track)) }
    );
  }

  async removeFavorite(discordId: string, favoriteId: number): Promise<void> {
    await this.request(`/users/${encodeURIComponent(discordId)}/favorites/${favoriteId}`, { method: 'DELETE' });
  }

  async listPlaylists(discordId: string, discordGuildId?: string): Promise<InternalPlaylistSummary[]> {
    const query = discordGuildId ? `?discord_guild_id=${encodeURIComponent(discordGuildId)}` : '';
    return this.request<InternalPlaylistSummary[]>(`/users/${encodeURIComponent(discordId)}/playlists${query}`);
  }

  async createPlaylist(discordId: string, name: string): Promise<InternalPlaylistSummary> {
    return this.request<InternalPlaylistSummary>(
      `/users/${encodeURIComponent(discordId)}/playlists`,
      { method: 'POST', body: JSON.stringify({ name }) }
    );
  }

  async getPlaylistTracks(
    discordId: string,
    playlistRef: string,
    discordGuildId?: string
  ): Promise<{ id: number; name: string; tracks: InternalPlaylistTrack[] }> {
    const query = discordGuildId ? `?discord_guild_id=${encodeURIComponent(discordGuildId)}` : '';
    return this.request(
      `/users/${encodeURIComponent(discordId)}/playlists/${encodeURIComponent(playlistRef)}/tracks${query}`
    );
  }

  async addTrackToPlaylist(
    discordId: string,
    playlistRef: string,
    track: QueueTrack,
    discordGuildId?: string
  ): Promise<{ playlist_name: string; track_title: string; position: number }> {
    const query = discordGuildId ? `?discord_guild_id=${encodeURIComponent(discordGuildId)}` : '';
    return this.request(
      `/users/${encodeURIComponent(discordId)}/playlists/${encodeURIComponent(playlistRef)}/tracks${query}`,
      { method: 'POST', body: JSON.stringify(this.serializeTrack(track)) }
    );
  }

  async removeTrackFromPlaylist(
    discordId: string,
    playlistRef: string,
    position: number,
    discordGuildId?: string
  ): Promise<{ message: string }> {
    const query = discordGuildId ? `?discord_guild_id=${encodeURIComponent(discordGuildId)}` : '';
    return this.request(
      `/users/${encodeURIComponent(discordId)}/playlists/${encodeURIComponent(playlistRef)}/tracks/${position}${query}`,
      { method: 'DELETE' }
    );
  }
}

export const internalApi = new InternalApiService();
