import { Client } from 'discord.js';
import { MusicManager } from '../music/MusicManager';

export type ActiveGuildReason = 'user_and_bot_vc' | 'user_vc' | 'bot_active';

export interface ActiveGuildMatch {
  discord_guild_id: string | null;
  reason: ActiveGuildReason | null;
}

/**
 * Resolves which server from `allowedGuildIds` should be selected by default
 * for `discordUserId` when opening the web player:
 * 1. A server where both the user and bot are in the same voice channel
 * 2. A server where the user is currently connected to a voice channel
 * 3. A server where the bot is currently active/playing
 */
export function resolveActiveGuildId(
  client: Pick<Client, 'guilds'>,
  musicManager: Pick<MusicManager, 'shoukaku' | 'getState'>,
  discordUserId: string | null | undefined,
  allowedGuildIds: string[]
): ActiveGuildMatch {
  let bestMatch: { guildId: string; reason: ActiveGuildReason; score: number } | null = null;

  for (const guildId of allowedGuildIds) {
    const guild = client.guilds?.cache?.get(guildId);
    if (!guild) continue;

    const userChannelId = discordUserId
      ? guild.voiceStates?.cache?.get(discordUserId)?.channelId ??
        guild.members?.cache?.get(discordUserId)?.voice?.channelId ??
        null
      : null;

    const botChannelId =
      musicManager.shoukaku?.connections?.get(guildId)?.channelId ??
      guild.members?.me?.voice?.channelId ??
      null;

    const state = musicManager.getState(guildId);
    const isPlaying = Boolean(state?.isPlaying);
    const hasTrack = Boolean(state?.currentTrack);

    let candidate: { reason: ActiveGuildReason; score: number } | null = null;
    if (userChannelId && botChannelId && userChannelId === botChannelId) {
      candidate = {
        reason: 'user_and_bot_vc',
        score: 300 + (isPlaying ? 20 : hasTrack ? 10 : 0),
      };
    } else if (userChannelId) {
      candidate = {
        reason: 'user_vc',
        score: 200 + (isPlaying ? 20 : botChannelId ? 10 : 0),
      };
    } else if (isPlaying || hasTrack || botChannelId) {
      candidate = {
        reason: 'bot_active',
        score: 100 + (isPlaying ? 20 : hasTrack ? 10 : 0),
      };
    }

    if (candidate && (!bestMatch || candidate.score > bestMatch.score)) {
      bestMatch = { guildId, ...candidate };
    }
  }

  return bestMatch
    ? { discord_guild_id: bestMatch.guildId, reason: bestMatch.reason }
    : { discord_guild_id: null, reason: null };
}
