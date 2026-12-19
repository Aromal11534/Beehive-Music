/**
 * Music control commands — pause, resume, stop, leave, skip, previous, replay,
 * nowplaying, volume, seek, search, autoplay, filter
 */

import { SlashCommandBuilder, ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { LoadType, type Track } from 'shoukaku';
import { BotCommand, FilterPreset } from '../../types';
import { MusicManager } from '../../music/MusicManager';
import {
  errorEmbed,
  formatDuration,
  nowPlayingResponsePayload,
  searchSelectRow,
  successEmbed,
} from '../../utils/embeds';
import { searchCache } from '../../utils/searchCache';
import { voiceControlError } from '../../utils/voiceGuard';

let musicManager: MusicManager;
export function setMusicManager(mm: MusicManager) { musicManager = mm; }

async function rejectInvalidControl(
  interaction: ChatInputCommandInteraction,
  requireModPermission = true
): Promise<boolean> {
  const error = voiceControlError(interaction, musicManager, { requireModPermission });
  if (!error) return false;
  await interaction.reply({ embeds: [errorEmbed(error)], ephemeral: true });
  return true;
}

export const pause: BotCommand = {
  data: new SlashCommandBuilder().setName('pause').setDescription('Pause playback (requires voice mod/kick permissions)'),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    const guildId = interaction.guildId!;
    const state = musicManager.getState(guildId);
    if (!state.currentTrack) {
      await interaction.reply({ embeds: [errorEmbed('Nothing is currently playing.')], ephemeral: true });
      return;
    }
    if (state.isPaused) {
      await interaction.reply({ embeds: [errorEmbed('Playback is already paused. Use `/resume` or the Resume button.')], ephemeral: true });
      return;
    }
    if (!(await musicManager.pause(guildId))) {
      await interaction.reply({ embeds: [errorEmbed('Could not pause playback.')], ephemeral: true });
      return;
    }
    await interaction.reply(nowPlayingResponsePayload(musicManager.getState(guildId)));
  },
};

export const resume: BotCommand = {
  data: new SlashCommandBuilder().setName('resume').setDescription('Resume paused playback (requires voice mod/kick permissions)'),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    const guildId = interaction.guildId!;
    const state = musicManager.getState(guildId);
    if (!state.currentTrack) {
      await interaction.reply({ embeds: [errorEmbed('Nothing is currently loaded.')], ephemeral: true });
      return;
    }
    if (!state.isPaused) {
      await interaction.reply({ embeds: [errorEmbed('Playback is already running.')], ephemeral: true });
      return;
    }
    if (!(await musicManager.resume(guildId))) {
      await interaction.reply({ embeds: [errorEmbed('Could not resume playback.')], ephemeral: true });
      return;
    }
    await interaction.reply(nowPlayingResponsePayload(musicManager.getState(guildId)));
  },
};

export const stop: BotCommand = {
  data: new SlashCommandBuilder().setName('stop').setDescription('Stop playback, clear queue, and disconnect'),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    await musicManager.disconnect(interaction.guildId!);
    await interaction.reply({ embeds: [successEmbed('Stopped playback and disconnected.')] });
  },
};

export const leave: BotCommand = {
  data: new SlashCommandBuilder().setName('leave').setDescription('Disconnect Beehive from the voice channel'),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    await musicManager.disconnect(interaction.guildId!);
    await interaction.reply({ embeds: [successEmbed('Disconnected from voice channel.')] });
  },
};

export const skip: BotCommand = {
  data: new SlashCommandBuilder().setName('skip').setDescription('Skip the current track'),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    const guildId = interaction.guildId!;
    if (await musicManager.skip(guildId)) {
      const state = musicManager.getState(guildId);
      if (state.currentTrack) {
        await interaction.reply(nowPlayingResponsePayload(state));
      } else {
        await interaction.reply({ embeds: [successEmbed('Skipped — queue finished.')] });
      }
    } else {
      await interaction.reply({ embeds: [errorEmbed('Nothing to skip.')], ephemeral: true });
    }
  },
};

export const previous: BotCommand = {
  data: new SlashCommandBuilder().setName('previous').setDescription('Play the previous track'),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    const guildId = interaction.guildId!;
    if (await musicManager.playPrevious(guildId)) {
      await interaction.reply(nowPlayingResponsePayload(musicManager.getState(guildId)));
    } else {
      await interaction.reply({ embeds: [errorEmbed('No previous track in history.')], ephemeral: true });
    }
  },
};

export const replay: BotCommand = {
  data: new SlashCommandBuilder().setName('replay').setDescription('Restart the current track from 0:00'),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    const guildId = interaction.guildId!;
    if (!(await musicManager.seek(guildId, 0))) {
      await interaction.reply({ embeds: [errorEmbed('Nothing is currently playing.')], ephemeral: true });
      return;
    }
    await interaction.reply(nowPlayingResponsePayload(musicManager.getState(guildId)));
  },
};

export const nowplaying: BotCommand = {
  data: new SlashCommandBuilder().setName('nowplaying').setDescription('Show the currently playing track with controls'),
  async execute(interaction: ChatInputCommandInteraction) {
    const state = musicManager.getState(interaction.guildId!);
    if (!state.currentTrack) {
      await interaction.reply({ embeds: [errorEmbed('Nothing is playing right now.')], ephemeral: true });
      return;
    }
    await interaction.reply(nowPlayingResponsePayload(state));
  },
};

export const volume: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Set the playback volume')
    .addIntegerOption(opt => opt.setName('level').setDescription('Volume level (0-200)').setRequired(true).setMinValue(0).setMaxValue(200)),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    const level = interaction.options.getInteger('level', true);
    if (!(await musicManager.setVolume(interaction.guildId!, level))) {
      await interaction.reply({ embeds: [errorEmbed('No active player to adjust volume.')], ephemeral: true });
      return;
    }
    await interaction.reply({ embeds: [successEmbed(`Volume set to **${level}%**`)] });
  },
};

export const seek: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('seek')
    .setDescription('Seek to a position in the current track')
    .addIntegerOption(opt => opt.setName('seconds').setDescription('Position in seconds').setRequired(true).setMinValue(0)),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    const seconds = interaction.options.getInteger('seconds', true);
    if (!(await musicManager.seek(interaction.guildId!, seconds * 1000))) {
      await interaction.reply({ embeds: [errorEmbed('Nothing is active to seek.')], ephemeral: true });
      return;
    }
    await interaction.reply({ embeds: [successEmbed(`Seeked to **${formatDuration(seconds * 1000)}**`)] });
  },
};

export const search: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('search')
    .setDescription('Search for tracks and pick one to play')
    .addStringOption(opt => opt.setName('query').setDescription('Search query').setRequired(true)),
  async execute(interaction: ChatInputCommandInteraction) {
    await interaction.deferReply();
    const query = interaction.options.getString('query', true);

    try {
      const result = await musicManager.search(query);
      if (!result || result.loadType === LoadType.EMPTY || result.loadType === LoadType.ERROR) {
        await interaction.editReply({ embeds: [errorEmbed('No results found.')] });
        return;
      }

      const tracks: Track[] = (result.loadType === LoadType.PLAYLIST
        ? result.data.tracks
        : Array.isArray(result.data) ? result.data : [result.data]
      ).slice(0, 10);

      if (tracks.length === 0) {
        await interaction.editReply({ embeds: [errorEmbed('No results found.')] });
        return;
      }

      const sessionId = searchCache.save(tracks);
      const embed = new EmbedBuilder()
        .setColor(0xF59E0B)
        .setTitle('🔍 Search Results')
        .setDescription(
          tracks.map((t, i) =>
            `\`${i + 1}.\` **[${t.info.title.replace(/[[\]()]/g, '')}](${t.info.uri})** — ${t.info.author} (\`${formatDuration(t.info.length)}\`)`
          ).join('\n').slice(0, 4000)
        )
        .setFooter({ text: 'Choose a track from the menu below to play or queue it' });

      await interaction.editReply({
        embeds: [embed],
        components: [searchSelectRow(sessionId, tracks)],
      });
    } catch {
      await interaction.editReply({ embeds: [errorEmbed('Search failed.')] });
    }
  },
};

export const autoplay: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('autoplay')
    .setDescription('Toggle or set automatic related-song playback when queue ends')
    .addBooleanOption(opt =>
      opt.setName('enabled').setDescription('Turn autoplay on or off (leave blank to toggle)').setRequired(false)
    ),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    const guildId = interaction.guildId!;
    const explicit = interaction.options.getBoolean('enabled');
    const current = musicManager.getQueue(guildId).autoplay;
    const next = explicit ?? !current;
    await musicManager.setAutoplay(guildId, next);
    await interaction.reply({
      embeds: [successEmbed(`Autoplay is now **${next ? 'ON ♾️' : 'OFF'}**`)],
    });
  },
};

export const filter: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('filter')
    .setDescription('Apply an audio effect preset to playback')
    .addStringOption(opt =>
      opt.setName('preset')
        .setDescription('Audio filter preset')
        .setRequired(true)
        .addChoices(
          { name: 'Off (Reset)', value: 'off' },
          { name: 'Bass Boost', value: 'bassboost' },
          { name: 'Nightcore', value: 'nightcore' },
          { name: 'Vaporwave (Slowed)', value: 'vaporwave' },
          { name: '8D Audio', value: '8d' },
          { name: 'Karaoke', value: 'karaoke' },
          { name: 'Lo-Fi', value: 'lofi' },
        )
    ),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction, true)) return;
    const preset = interaction.options.getString('preset', true) as FilterPreset;
    const applied = await musicManager.setFilterPreset(interaction.guildId!, preset);
    if (!applied) {
      await interaction.reply({ embeds: [errorEmbed('Start playing a track before changing audio filters.')], ephemeral: true });
      return;
    }
    const label = preset === 'off' ? 'Cleared audio filters' : `Applied **${preset}** filter`;
    await interaction.reply({ embeds: [successEmbed(label)] });
  },
};
