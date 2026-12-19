import { ActivityType, Client } from 'discord.js';
import { config } from '../config';
import { MusicManager } from '../music/MusicManager';
import { GuildPlayerState, QueueTrack } from '../types';

const MAX_ACTIVITY_LENGTH = 128;
const MAX_VOICE_STATUS_LENGTH = 500;
const MAX_APPLICATION_DESCRIPTION_LENGTH = 400;

export function formatApplicationDescription(webUrl: string = config.webUrl): string {
  const cleanUrl = (webUrl || 'https://beehive.kiducode.com').trim().replace(/\/+$/, '');
  const text = `Discord music bot with live web player.\n${cleanUrl}`;
  return text.length <= MAX_APPLICATION_DESCRIPTION_LENGTH
    ? text
    : text.slice(0, MAX_APPLICATION_DESCRIPTION_LENGTH);
}

export async function syncApplicationDescription(
  client: Pick<Client, 'application'>,
  webUrl: string = config.webUrl
): Promise<boolean> {
  if (!client.application) return false;
  const targetDescription = formatApplicationDescription(webUrl);
  try {
    const app = await client.application.fetch();
    if (app.description === targetDescription) return false;
    await app.edit({ description: targetDescription });
    return true;
  } catch (error) {
    console.warn('[BotProfile] Failed to update application description:', error);
    return false;
  }
}

function truncateWithEllipsis(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized;
  if (maxLength <= 1) return normalized.slice(0, maxLength);
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

export function formatTrackActivityLabel(track: Pick<QueueTrack, 'title' | 'author'>): string {
  const title = (track.title || 'Unknown Track').replace(/\s+/g, ' ').trim() || 'Unknown Track';
  const author = (track.author || '').replace(/\s+/g, ' ').trim();
  const hasUsefulAuthor =
    author.length > 0 &&
    !['unknown', 'unknown artist', 'various artists'].includes(author.toLowerCase()) &&
    !title.toLowerCase().includes(author.toLowerCase());

  return hasUsefulAuthor ? `${title} — ${author}` : title;
}

export function formatGlobalPresenceText(
  states: GuildPlayerState[]
): string | null {
  const withTracks = states.filter((state) => state.currentTrack !== null);
  if (withTracks.length === 0) {
    return null;
  }

  const playing = withTracks.filter((state) => !state.isPaused);
  if (playing.length > 1) {
    return `music in ${playing.length} servers`;
  }

  if (playing.length === 0 && withTracks.length > 1) {
    return `music in ${withTracks.length} servers`;
  }

  const target = playing.length === 1 ? playing[0] : withTracks[0];
  const prefix = playing.length === 1 ? '' : 'Paused: ';
  const maxLabelLen = Math.max(16, MAX_ACTIVITY_LENGTH - prefix.length);
  const label = truncateWithEllipsis(formatTrackActivityLabel(target.currentTrack!), maxLabelLen);

  return truncateWithEllipsis(`${prefix}${label}`, MAX_ACTIVITY_LENGTH);
}

export const IDLE_VOICE_CHANNEL_STATUS = 'Vibing in silence — use /play';

export function formatVoiceChannelStatus(
  state: GuildPlayerState | null,
  connectedToVoice: boolean = true
): string {
  if (!connectedToVoice) return '';
  if (!state?.currentTrack) return IDLE_VOICE_CHANNEL_STATUS;
  const prefix = state.isPaused ? 'Paused: ' : '';
  const maxLabelLen = Math.max(16, MAX_VOICE_STATUS_LENGTH - prefix.length);
  const label = truncateWithEllipsis(formatTrackActivityLabel(state.currentTrack), maxLabelLen);
  return `${prefix}${label}`;
}

export class PresenceSyncService {
  private lastGlobalActivity: string | null | undefined = undefined;
  private guildChannelIds = new Map<string, string>();
  private lastVoiceStatusByChannel = new Map<string, string>();

  constructor(
    private readonly client: Client,
    private readonly musicManager: MusicManager
  ) {}

  private getAllGuildStates(): GuildPlayerState[] {
    const states: GuildPlayerState[] = [];
    for (const guildId of this.musicManager.queues.keys()) {
      states.push(this.musicManager.getState(guildId));
    }
    return states;
  }

  private resolveBotVoiceChannelId(guildId: string): string | null {
    if (this.musicManager.isLeavingVoice?.(guildId)) {
      return null;
    }
    return (
      this.musicManager.shoukaku?.connections?.get(guildId)?.channelId ??
      this.client.guilds?.cache?.get(guildId)?.members?.me?.voice?.channelId ??
      null
    );
  }

  private async setVoiceChannelStatus(channelId: string, status: string): Promise<void> {
    if (!this.client.user) return;
    const prev = this.lastVoiceStatusByChannel.get(channelId);
    if (prev === status || (prev === undefined && status === '')) return;

    this.lastVoiceStatusByChannel.set(channelId, status);
    await this.client.rest
      .put(`/channels/${channelId}/voice-status`, { body: { status } })
      .catch(() => undefined);
  }

  syncGlobalPresence(): void {
    if (!this.client.user) return;
    const nextActivity = formatGlobalPresenceText(this.getAllGuildStates());
    if (nextActivity === this.lastGlobalActivity) return;

    this.lastGlobalActivity = nextActivity;
    if (nextActivity) {
      this.client.user.setActivity(nextActivity, { type: ActivityType.Listening });
    } else {
      this.client.user.setPresence({ activities: [] });
    }
  }

  async clearVoiceChannel(channelId: string): Promise<void> {
    await this.setVoiceChannelStatus(channelId, '');
  }

  async syncVoiceChannelStatus(guildId: string, state: GuildPlayerState | null): Promise<void> {
    const prevChannelId = this.guildChannelIds.get(guildId);
    const channelId = this.resolveBotVoiceChannelId(guildId);

    if (prevChannelId && prevChannelId !== channelId) {
      await this.setVoiceChannelStatus(prevChannelId, '');
    }

    if (channelId) {
      this.guildChannelIds.set(guildId, channelId);
      await this.setVoiceChannelStatus(channelId, formatVoiceChannelStatus(state, true));
    } else {
      this.guildChannelIds.delete(guildId);
    }
  }

  async syncGuild(guildId: string, state?: GuildPlayerState): Promise<void> {
    const resolvedState = state ?? this.musicManager.getState(guildId);
    this.syncGlobalPresence();
    await this.syncVoiceChannelStatus(guildId, resolvedState);
  }

  async syncAll(): Promise<void> {
    this.syncGlobalPresence();
    const guildIds = new Set<string>([
      ...this.musicManager.queues.keys(),
      ...(this.client.guilds?.cache?.keys() ?? []),
    ]);
    const tasks: Promise<void>[] = [];
    for (const guildId of guildIds) {
      tasks.push(this.syncVoiceChannelStatus(guildId, this.musicManager.getState(guildId)));
    }
    await Promise.all(tasks);
  }
}
