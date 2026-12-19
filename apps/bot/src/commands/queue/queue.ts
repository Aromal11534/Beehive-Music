/**
 * Queue management commands — queue, history, shuffle, loop, clear, remove, move, jump, removedupes
 */

import { EmbedBuilder, SlashCommandBuilder, ChatInputCommandInteraction } from 'discord.js';
import { BotCommand } from '../../types';
import { MusicManager } from '../../music/MusicManager';
import {
  errorEmbed,
  formatDuration,
  queueEmbed,
  queuePaginationRow,
  successEmbed,
} from '../../utils/embeds';
import { voiceControlError } from '../../utils/voiceGuard';

let musicManager: MusicManager;
export function setMusicManager(mm: MusicManager) { musicManager = mm; }

async function rejectInvalidControl(interaction: ChatInputCommandInteraction): Promise<boolean> {
  const error = voiceControlError(interaction, musicManager, { requireModPermission: true });
  if (!error) return false;
  await interaction.reply({ embeds: [errorEmbed(error)], ephemeral: true });
  return true;
}

export const queue: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Show the current queue with page buttons')
    .addIntegerOption(opt => opt.setName('page').setDescription('Page number').setRequired(false).setMinValue(1)),
  async execute(interaction: ChatInputCommandInteraction) {
    const guildId = interaction.guildId!;
    const q = musicManager.getQueue(guildId);
    const page = (interaction.options.getInteger('page') || 1) - 1;
    await interaction.reply({
      embeds: [queueEmbed(q.tracks, q.current, page)],
      components: queuePaginationRow(page, q.length),
    });
  },
};

export const history: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('history')
    .setDescription('Show recently played tracks in this server')
    .addIntegerOption(opt => opt.setName('page').setDescription('Page number').setRequired(false).setMinValue(1)),
  async execute(interaction: ChatInputCommandInteraction) {
    const q = musicManager.getQueue(interaction.guildId!);
    const items = [...q.history].reverse();
    if (items.length === 0) {
      await interaction.reply({ embeds: [errorEmbed('No tracks played recently in this session.')], ephemeral: true });
      return;
    }
    const pageSize = 10;
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    const page = Math.max(0, Math.min((interaction.options.getInteger('page') || 1) - 1, totalPages - 1));
    const start = page * pageSize;
    const slice = items.slice(start, start + pageSize);

    const embed = new EmbedBuilder()
      .setColor(0xF59E0B)
      .setTitle('🕘 Recently Played')
      .setDescription(
        slice.map((t, i) => `\`${start + i + 1}.\` **${t.title}** — ${t.author} (\`${formatDuration(t.duration)}\`)`).join('\n').slice(0, 4000)
      )
      .setFooter({ text: `Page ${page + 1}/${totalPages} • ${items.length} track(s)` });

    await interaction.reply({ embeds: [embed] });
  },
};

export const shuffle: BotCommand = {
  data: new SlashCommandBuilder().setName('shuffle').setDescription('Shuffle the queue'),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction)) return;
    const guildId = interaction.guildId!;
    const q = musicManager.getQueue(guildId);
    if (q.length < 2) {
      await interaction.reply({ embeds: [errorEmbed('Need at least 2 tracks in queue to shuffle.')], ephemeral: true });
      return;
    }
    await musicManager.shuffleQueue(guildId);
    await interaction.reply({ embeds: [successEmbed(`Shuffled **${q.length}** tracks`)] });
  },
};

export const loop: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('loop')
    .setDescription('Set loop mode')
    .addStringOption(opt =>
      opt.setName('mode')
        .setDescription('Loop mode')
        .setRequired(true)
        .addChoices(
          { name: 'Off', value: 'off' },
          { name: 'Track', value: 'track' },
          { name: 'Queue', value: 'queue' },
        )
    ),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction)) return;
    const mode = interaction.options.getString('mode', true) as 'off' | 'track' | 'queue';
    await musicManager.setLoopMode(interaction.guildId!, mode);

    const labels = { off: '▶️ Off', track: '🔂 Track', queue: '🔁 Queue' };
    await interaction.reply({ embeds: [successEmbed(`Loop mode: **${labels[mode]}**`)] });
  },
};

export const clear: BotCommand = {
  data: new SlashCommandBuilder().setName('clear').setDescription('Clear all upcoming tracks in the queue'),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction)) return;
    const guildId = interaction.guildId!;
    const q = musicManager.getQueue(guildId);
    if (q.length === 0) {
      await interaction.reply({ embeds: [errorEmbed('The queue is already empty.')], ephemeral: true });
      return;
    }
    const count = q.length;
    await musicManager.clearQueue(guildId);
    await interaction.reply({ embeds: [successEmbed(`Cleared **${count}** track(s) from the queue`)] });
  },
};

export const removedupes: BotCommand = {
  data: new SlashCommandBuilder().setName('removedupes').setDescription('Remove duplicate tracks from the queue'),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction)) return;
    const removed = await musicManager.removeDuplicates(interaction.guildId!);
    if (removed === 0) {
      await interaction.reply({ embeds: [successEmbed('No duplicate tracks found in the queue.')], ephemeral: true });
      return;
    }
    await interaction.reply({ embeds: [successEmbed(`Removed **${removed}** duplicate track(s).`)] });
  },
};

export const remove: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Remove a track from the queue')
    .addIntegerOption(opt => opt.setName('position').setDescription('Track position (1-based)').setRequired(true).setMinValue(1)),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction)) return;
    const pos = interaction.options.getInteger('position', true) - 1;
    const guildId = interaction.guildId!;
    const targetTitle = musicManager.getQueue(guildId).tracks[pos]?.title;
    if (await musicManager.removeQueuedTrack(guildId, pos)) {
      await interaction.reply({ embeds: [successEmbed(`Removed **${targetTitle || 'track'}**`)] });
    } else {
      await interaction.reply({ embeds: [errorEmbed('Invalid position')], ephemeral: true });
    }
  },
};

export const move: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('move')
    .setDescription('Move a track in the queue')
    .addIntegerOption(opt => opt.setName('from').setDescription('Current position').setRequired(true).setMinValue(1))
    .addIntegerOption(opt => opt.setName('to').setDescription('New position').setRequired(true).setMinValue(1)),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction)) return;
    const from = interaction.options.getInteger('from', true) - 1;
    const to = interaction.options.getInteger('to', true) - 1;
    if (await musicManager.moveQueuedTrack(interaction.guildId!, from, to)) {
      await interaction.reply({ embeds: [successEmbed(`Moved track from #${from + 1} to #${to + 1}`)] });
    } else {
      await interaction.reply({ embeds: [errorEmbed('Invalid positions')], ephemeral: true });
    }
  },
};

export const jump: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('jump')
    .setDescription('Jump to a specific track in the queue')
    .addIntegerOption(opt => opt.setName('position').setDescription('Track position').setRequired(true).setMinValue(1)),
  async execute(interaction: ChatInputCommandInteraction) {
    if (await rejectInvalidControl(interaction)) return;
    const pos = interaction.options.getInteger('position', true) - 1;
    const guildId = interaction.guildId!;
    if (await musicManager.jumpTo(guildId, pos)) {
      const track = musicManager.getQueue(guildId).current;
      await interaction.reply({ embeds: [successEmbed(`Jumped to **${track?.title || 'selected track'}**`)] });
    } else {
      await interaction.reply({ embeds: [errorEmbed('Invalid position')], ephemeral: true });
    }
  },
};
