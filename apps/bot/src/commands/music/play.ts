/**
 * /play, /playnext, /join — Track & playlist playback and voice join commands
 */

import {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  GuildMember,
  InteractionEditReplyOptions,
  Message,
  SlashCommandBuilder,
} from 'discord.js';
import { registerAnnouncementMessage, setFallbackTextChannel } from '../../handlers/componentHandler';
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

const autocompleteSeq = new Map<string, number>();

function formatTrackDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function toAutocompleteChoices(tracks: Track[]): Array<{ name: string; value: string }> {
  return tracks.slice(0, 10).map((t) => {
    const duration = formatTrackDuration(t.info.length);
    const author = t.info.author?.trim();
    const suffix = [author ? ` — ${author}` : '', duration ? ` (${duration})` : ''].join('');
    const maxTitle = Math.max(10, 100 - suffix.length);
    const rawTitle = (t.info.title || 'Unknown').trim();
    const title = rawTitle.length > maxTitle ? `${rawTitle.slice(0, maxTitle - 1)}…` : rawTitle;
    const name = `${title}${suffix}`.slice(0, 100);
    const candidate = t.info.uri && t.info.uri.length <= 100
      ? t.info.uri
      : t.info.identifier && t.info.identifier.length <= 100
        ? t.info.identifier
        : rawTitle;
    return { name, value: candidate.slice(0, 100) };
  });
}

async function safeRespond(
  interaction: AutocompleteInteraction,
  choices: Array<{ name: string; value: string }>,
  query?: string,
  elapsedMs?: number
): Promise<void> {
  try {
    await interaction.respond(choices);
    if (query) {
      console.log(`[Autocomplete] q="${query}" choices=${choices.length} ms=${elapsedMs ?? 0}`);
    }
  } catch (err: unknown) {
    const code = (err as { code?: number } | null)?.code;
    console.warn(`[Autocomplete] respond failed q="${query ?? ''}" code=${code ?? 'unknown'} ms=${elapsedMs ?? 0}`);
  }
}

async function handlePlayAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const startedAt = Date.now();
  const focused = interaction.options.getFocused().trim();
  if (focused.length < 2) {
    await safeRespond(interaction, []);
    return;
  }

  if (/^https?:\/\//i.test(focused)) {
    await safeRespond(interaction, [
      { name: `Play URL: ${focused}`.slice(0, 100), value: focused.slice(0, 100) },
    ], focused, Date.now() - startedAt);
    return;
  }

  // Instant 0ms reply on in-memory cache hit
  const cached = musicManager.getCachedAutocomplete(focused);
  if (cached) {
    await safeRespond(interaction, toAutocompleteChoices(cached), focused, Date.now() - startedAt);
    return;
  }

  // Light per-user debounce so rapid typing doesn't spam Lavalink
  const userId = interaction.user.id;
  const seq = (autocompleteSeq.get(userId) ?? 0) + 1;
  autocompleteSeq.set(userId, seq);
  await new Promise((resolve) => setTimeout(resolve, 120));
  if (autocompleteSeq.get(userId) !== seq) {
    return;
  }

  const tracks = await musicManager.searchAutocomplete(focused, 2000);
  if (autocompleteSeq.get(userId) !== seq) {
    return;
  }
  await safeRespond(interaction, toAutocompleteChoices(tracks), focused, Date.now() - startedAt);
}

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

async function replyOrSend(
  interaction: ChatInputCommandInteraction,
  payload: InteractionEditReplyOptions
): Promise<Message | null> {
  try {
    return await interaction.editReply(payload);
  } catch (err: unknown) {
    const code = (err as { code?: number } | null)?.code;
    if (code === 10008 || code === 10062) {
      const ch = interaction.channel;
      if (ch && ch.isTextBased() && 'send' in ch) {
        return await ch.send(payload as Parameters<typeof ch.send>[0]).catch(() => null);
      }
      return null;
    }
    throw err;
  }
}

export async function enqueueTrackList(
  interaction: ChatInputCommandInteraction,
  tracks: QueueTrack[],
  options: { playNext?: boolean; label?: string } = {}
): Promise<void> {
  const guildId = interaction.guildId!;
  const sessionErr = musicManager.getActiveSessionConflictError(guildId, interaction.user.id);
  if (sessionErr) {
    await replyOrSend(interaction, { embeds: [errorEmbed(sessionErr)] });
    return;
  }

  const member = interaction.member as GuildMember | null;
  const channelId = member?.voice?.channel?.id ?? interaction.guild?.voiceStates.cache.get(interaction.user.id)?.channelId;
  if (!channelId) {
    await interaction.editReply({ embeds: [errorEmbed('Join a voice channel first.')] });
    return;
  }

  const limits = await applyGuildDefaultsOnJoin(guildId);
  await musicManager.joinChannel(guildId, channelId);
  musicManager.claimSessionOwner(guildId, interaction.user.id);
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
        await replyOrSend(interaction, { embeds: [errorEmbed('Failed to play that track.')] });
        return;
      }
      const stateAfter = musicManager.getState(guildId);
      const sent = await replyOrSend(interaction, nowPlayingResponsePayload(stateAfter));
      await registerAnnouncementMessage(guildId, sent, stateAfter);
      return;
    }

    if (options.playNext) {
      queue.addNext(track);
      musicManager.scheduleQueuePreload(guildId);
      await replyOrSend(interaction, { embeds: [trackAddedEmbed(track, 1)] });
      await musicManager.publishState(guildId);
      return;
    }

    if (!queue.add(track)) {
      await replyOrSend(interaction, { embeds: [errorEmbed(`Queue limit is ${queue.maxSize} tracks.`)] });
      return;
    }
    musicManager.scheduleQueuePreload(guildId);
    await replyOrSend(interaction, { embeds: [trackAddedEmbed(track, queue.length)] });
    await musicManager.publishState(guildId);
    return;
  }

  const added = queue.addMany(filtered);
  if (added !== filtered.length) {
    await replyOrSend(interaction, { embeds: [errorEmbed(`Queue limit is ${queue.maxSize} tracks.`)] });
    return;
  }
  if (!queue.current) {
    const first = queue.next();
    if (first) {
      await musicManager.playTrack(guildId, first);
    }
    const stateAfter = musicManager.getState(guildId);
    const sent = await replyOrSend(interaction, {
      content: `Queued **${filtered.length}** tracks${options.label ? ` from **${options.label}**` : ''}`,
      ...nowPlayingResponsePayload(stateAfter),
    });
    await registerAnnouncementMessage(guildId, sent, stateAfter);
  } else {
    musicManager.scheduleQueuePreload(guildId);
    await musicManager.publishState(guildId);
    await replyOrSend(interaction, {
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

  const sessionErr = musicManager.getActiveSessionConflictError(interaction.guildId!, interaction.user.id);
  if (sessionErr) {
    await interaction.reply({ embeds: [errorEmbed(sessionErr)], ephemeral: true });
    return;
  }

  await interaction.deferReply();
  const query = interaction.options.getString('query', true);
  const guildId = interaction.guildId!;
  if (interaction.channelId) {
    setFallbackTextChannel(guildId, interaction.channelId);
  }

  try {
    const result = await musicManager.search(query);
    if (!result || result.loadType === LoadType.EMPTY || result.loadType === LoadType.ERROR) {
      await replyOrSend(interaction, { embeds: [errorEmbed('No results found for that query.')] });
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
    await replyOrSend(interaction, { embeds: [errorEmbed(msg)] }).catch(() => undefined);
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
        .setAutocomplete(true)
    )
    .addBooleanOption(opt =>
      opt.setName('playnext')
        .setDescription('Insert at #1 to play right after the current track')
        .setRequired(false)
    ),

  async autocomplete(interaction: AutocompleteInteraction) {
    await handlePlayAutocomplete(interaction);
  },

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
        .setAutocomplete(true)
    ),

  async autocomplete(interaction: AutocompleteInteraction) {
    await handlePlayAutocomplete(interaction);
  },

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

    const sessionErr = musicManager.getActiveSessionConflictError(interaction.guildId!, interaction.user.id);
    if (sessionErr) {
      await interaction.reply({ embeds: [errorEmbed(sessionErr)], ephemeral: true });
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
      musicManager.claimSessionOwner(interaction.guildId!, interaction.user.id);
      await interaction.reply({ embeds: [successEmbed(`Joined **${channel.name}**`)] });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Could not join voice channel.';
      await interaction.reply({ embeds: [errorEmbed(msg)], ephemeral: true });
    }
  },
};
