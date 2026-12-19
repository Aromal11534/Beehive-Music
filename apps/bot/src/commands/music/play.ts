/**
 * /play, /playnext, /join — Track & playlist playback and voice join commands
 */

import { SlashCommandBuilder, ChatInputCommandInteraction, GuildMember } from 'discord.js';
import { LoadType, type Track } from 'shoukaku';
import { BotCommand, QueueTrack } from '../../types';
import { MusicManager } from '../../music/MusicManager';
import {
  errorEmbed,
  nowPlayingResponsePayload,
  successEmbed,
  trackAddedEmbed,
} from '../../utils/embeds';
import { getArtworkUrl } from '../../utils/helpers';
import { voiceControlError } from '../../utils/voiceGuard';
import { internalApi } from '../../services/InternalApiService';

let musicManager: MusicManager;
export function setMusicManager(mm: MusicManager) { musicManager = mm; }

export function toQueueTrack(
  t: Track,
  requestedBy: string,
  requestedById: string,
  maxDurationMs?: number
): QueueTrack {
  return {
    encoded: t.encoded,
    title: t.info.title,
    author: t.info.author || 'Unknown Artist',
    url: t.info.uri ?? t.info.identifier,
    identifier: t.info.identifier,
    duration: t.info.length,
    artworkUrl: getArtworkUrl({
      artworkUrl: t.info.artworkUrl,
      sourceName: t.info.sourceName,
      identifier: t.info.identifier,
    }),
    source: t.info.sourceName || 'youtube',
    requestedBy,
    requestedById,
    maxDurationMs,
  };
}

export async function applyGuildDefaultsOnJoin(guildId: string): Promise<{
  maxQueueSize?: number;
  maxSongDurationMs?: number;
}> {
  const settings = await internalApi.getGuildSettings(guildId, true);
  if (!settings) return {};

  const queue = musicManager.getQueue(guildId);
  const hadConnection = musicManager.shoukaku.connections.has(guildId);
  if (!hadConnection && !queue.current && queue.length === 0) {
    queue.volume = settings.default_volume ?? 80;
    queue.autoplay = Boolean(settings.autoplay_enabled);
    if (settings.loop_mode === 'off' || settings.loop_mode === 'track' || settings.loop_mode === 'queue') {
      queue.loopMode = settings.loop_mode;
    }
    if (settings.max_queue_size) {
      queue.maxSize = settings.max_queue_size;
    }
  }
  return {
    maxQueueSize: settings.max_queue_size ?? undefined,
    maxSongDurationMs: settings.max_song_duration ? settings.max_song_duration * 1000 : undefined,
  };
}

export async function enqueueTrackList(
  interaction: ChatInputCommandInteraction,
  tracks: QueueTrack[],
  options: { playNext?: boolean; label?: string } = {}
): Promise<void> {
  const guildId = interaction.guildId!;
  const member = interaction.member as GuildMember | null;
  const channelId = member?.voice?.channel?.id ?? interaction.guild?.voiceStates.cache.get(interaction.user.id)?.channelId;
  if (!channelId) {
    await interaction.editReply({ embeds: [errorEmbed('Join a voice channel first.')] });
    return;
  }

  const limits = await applyGuildDefaultsOnJoin(guildId);
  await musicManager.joinChannel(guildId, channelId);
  const queue = musicManager.getQueue(guildId);
  if (limits.maxQueueSize) queue.maxSize = limits.maxQueueSize;

  const filtered = limits.maxSongDurationMs
    ? tracks.map((t) => ({ ...t, maxDurationMs: limits.maxSongDurationMs }))
    : tracks;

  if (filtered.length === 0) {
    await interaction.editReply({ embeds: [errorEmbed('No playable tracks found.')] });
    return;
  }

  if (filtered.length === 1) {
    const track = filtered[0];
    if (!queue.current) {
      const started = await musicManager.playTrack(guildId, track);
      if (!started) {
        await interaction.editReply({ embeds: [errorEmbed('Failed to play that track.')] });
        return;
      }
      await interaction.editReply(nowPlayingResponsePayload(musicManager.getState(guildId)));
      return;
    }

    if (options.playNext) {
      queue.addNext(track);
      musicManager.scheduleQueuePreload(guildId);
      await interaction.editReply({ embeds: [trackAddedEmbed(track, 1)] });
      await musicManager.publishState(guildId);
      return;
    }

    if (!queue.add(track)) {
      await interaction.editReply({ embeds: [errorEmbed(`Queue limit is ${queue.maxSize} tracks.`)] });
      return;
    }
    musicManager.scheduleQueuePreload(guildId);
    await interaction.editReply({ embeds: [trackAddedEmbed(track, queue.length)] });
    await musicManager.publishState(guildId);
    return;
  }

  const added = queue.addMany(filtered);
  if (added !== filtered.length) {
    await interaction.editReply({ embeds: [errorEmbed(`Queue limit is ${queue.maxSize} tracks.`)] });
    return;
  }
  if (!queue.current) {
    const first = queue.next();
    if (first) {
      await musicManager.playTrack(guildId, first);
    }
    await interaction.editReply({
      content: `📋 Queued **${filtered.length}** tracks${options.label ? ` from **${options.label}**` : ''}`,
      ...nowPlayingResponsePayload(musicManager.getState(guildId)),
    });
  } else {
    musicManager.scheduleQueuePreload(guildId);
    await musicManager.publishState(guildId);
    await interaction.editReply({
      embeds: [successEmbed(`Added **${filtered.length}** tracks${options.label ? ` from **${options.label}**` : ''} to the queue.`)],
    });
  }
}

async function handlePlayCommand(
  interaction: ChatInputCommandInteraction,
  playNextOption: boolean
): Promise<void> {
  const voiceErr = voiceControlError(interaction, musicManager, { requireModPermission: false });
  if (voiceErr) {
    await interaction.reply({ embeds: [errorEmbed(voiceErr)], ephemeral: true });
    return;
  }

  await interaction.deferReply();
  const query = interaction.options.getString('query', true);
  const guildId = interaction.guildId!;

  try {
    const result = await musicManager.search(query);
    if (!result || result.loadType === LoadType.EMPTY || result.loadType === LoadType.ERROR) {
      await interaction.editReply({ embeds: [errorEmbed('No results found for that query.')] });
      return;
    }

    const limits = await applyGuildDefaultsOnJoin(guildId);
    if (result.loadType === LoadType.PLAYLIST) {
      const tracks = result.data.tracks.map((t) =>
        toQueueTrack(t, interaction.user.displayName, interaction.user.id, limits.maxSongDurationMs)
      );
      await enqueueTrackList(interaction, tracks, { label: result.data.info.name || 'Playlist' });
      return;
    }

    const trackData: Track = result.loadType === LoadType.SEARCH ? result.data[0] : result.data;
    const track = toQueueTrack(
      trackData,
      interaction.user.displayName,
      interaction.user.id,
      limits.maxSongDurationMs
    );
    await enqueueTrackList(interaction, [track], { playNext: playNextOption });
  } catch (error) {
    console.error('[Play]', error);
    const msg = error instanceof Error ? error.message : 'Failed to play track.';
    await interaction.editReply({ embeds: [errorEmbed(msg)] });
  }
}

export const play: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a song or playlist by search query or URL')
    .addStringOption(opt =>
      opt.setName('query')
        .setDescription('Search query or URL (YouTube, YT Music, SoundCloud)')
        .setRequired(true)
    )
    .addBooleanOption(opt =>
      opt.setName('playnext')
        .setDescription('Insert at #1 to play right after the current track')
        .setRequired(false)
    ),

  async execute(interaction: ChatInputCommandInteraction) {
    const playNextOption = interaction.options.getBoolean('playnext') ?? false;
    await handlePlayCommand(interaction, playNextOption);
  },
};

export const playnext: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('playnext')
    .setDescription('Add a song to the front of the queue (#1 up next)')
    .addStringOption(opt =>
      opt.setName('query')
        .setDescription('Search query or URL')
        .setRequired(true)
    ),

  async execute(interaction: ChatInputCommandInteraction) {
    await handlePlayCommand(interaction, true);
  },
};

export const join: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('join')
    .setDescription('Summon Beehive to your voice channel'),

  async execute(interaction: ChatInputCommandInteraction) {
    const voiceErr = voiceControlError(interaction, musicManager, { requireModPermission: false });
    if (voiceErr) {
      await interaction.reply({ embeds: [errorEmbed(voiceErr)], ephemeral: true });
      return;
    }

    const member = interaction.member as GuildMember | null;
    const channel = member?.voice?.channel;
    if (!channel) {
      await interaction.reply({ embeds: [errorEmbed('Join a voice channel first.')], ephemeral: true });
      return;
    }

    try {
      await applyGuildDefaultsOnJoin(interaction.guildId!);
      await musicManager.joinChannel(interaction.guildId!, channel.id);
      await interaction.reply({ embeds: [successEmbed(`Joined **${channel.name}**`)] });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Could not join voice channel.';
      await interaction.reply({ embeds: [errorEmbed(msg)], ephemeral: true });
    }
  },
};
