/**
 * /favorites — Synced favorites management backed by Beehive API
 */

import { EmbedBuilder, SlashCommandBuilder, ChatInputCommandInteraction } from 'discord.js';
import { config } from '../../config';
import { MusicManager } from '../../music/MusicManager';
import { internalApi, InternalApiError } from '../../services/InternalApiService';
import { BotCommand, QueueTrack } from '../../types';
import { errorEmbed, formatDuration, successEmbed } from '../../utils/embeds';
import { voiceControlError } from '../../utils/voiceGuard';
import { enqueueTrackList } from '../music/play';

let musicManager: MusicManager;
export function setMusicManager(mm: MusicManager) { musicManager = mm; }

export const favorites: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('favorites')
    .setDescription('Manage and play your synced favorite tracks')
    .addSubcommand(sub => sub.setName('add').setDescription('Add the currently playing track to favorites'))
    .addSubcommand(sub =>
      sub.setName('remove').setDescription('Remove a track from favorites')
        .addIntegerOption(opt => opt.setName('id').setDescription('Favorite ID from /favorites list').setRequired(true).setMinValue(1))
    )
    .addSubcommand(sub => sub.setName('list').setDescription('List your favorite tracks'))
    .addSubcommand(sub =>
      sub.setName('play').setDescription('Queue and play your favorites')
        .addBooleanOption(opt => opt.setName('shuffle').setDescription('Shuffle favorites before queuing').setRequired(false))
    ),

  async execute(interaction: ChatInputCommandInteraction) {
    const subcommand = interaction.options.getSubcommand();
    const guildId = interaction.guildId!;
    const discordId = interaction.user.id;

    try {
      switch (subcommand) {
        case 'add': {
          const current = musicManager.getQueue(guildId).current;
          if (!current) {
            await interaction.reply({ embeds: [errorEmbed('Nothing is playing right now.')], ephemeral: true });
            return;
          }
          await interaction.deferReply({ ephemeral: true });
          const fav = await internalApi.addFavorite(discordId, current);
          await interaction.editReply({
            embeds: [successEmbed(`Saved **${fav.track_title}** to your favorites (ID \`${fav.id}\`).`)],
          });
          return;
        }

        case 'remove': {
          const id = interaction.options.getInteger('id', true);
          await interaction.deferReply({ ephemeral: true });
          await internalApi.removeFavorite(discordId, id);
          await interaction.editReply({
            embeds: [successEmbed(`Removed favorite \`#${id}\`.`)],
          });
          return;
        }

        case 'list': {
          await interaction.deferReply({ ephemeral: true });
          const items = await internalApi.listFavorites(discordId);
          if (items.length === 0) {
            await interaction.editReply({
              embeds: [errorEmbed('You have no favorites yet. Use `/favorites add` while a song is playing.')],
            });
            return;
          }
          const embed = new EmbedBuilder()
            .setColor(0xF59E0B)
            .setTitle('⭐ Your Favorites')
            .setDescription(
              items.slice(0, 20).map((f) =>
                `\`#${f.id}\` **${f.track_title}** — ${f.track_author || 'Unknown'} (\`${formatDuration(f.duration_ms || 0)}\`)`
              ).join('\n').slice(0, 4000)
            )
            .setFooter({ text: `Showing ${Math.min(20, items.length)} of ${items.length} • Use /favorites play` });
          await interaction.editReply({ embeds: [embed] });
          return;
        }

        case 'play': {
          const voiceErr = voiceControlError(interaction, musicManager, { requireModPermission: false });
          if (voiceErr) {
            await interaction.reply({ embeds: [errorEmbed(voiceErr)], ephemeral: true });
            return;
          }
          const shouldShuffle = interaction.options.getBoolean('shuffle') ?? false;
          await interaction.deferReply();

          const items = await internalApi.listFavorites(discordId);
          if (items.length === 0) {
            await interaction.editReply({ embeds: [errorEmbed('You have no favorites saved yet.')] });
            return;
          }

          const queueTracks: QueueTrack[] = items.map((f) => ({
            title: f.track_title,
            author: f.track_author || 'Unknown Artist',
            url: f.track_url,
            identifier: f.track_identifier || f.track_url,
            duration: f.duration_ms || 0,
            artworkUrl: f.artwork_url || undefined,
            source: f.source || 'youtube',
            requestedBy: interaction.user.displayName,
            requestedById: discordId,
          }));
          if (shouldShuffle) {
            for (let i = queueTracks.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [queueTracks[i], queueTracks[j]] = [queueTracks[j], queueTracks[i]];
            }
          }
          await enqueueTrackList(interaction, queueTracks, { label: 'Your Favorites' });
          return;
        }
      }
    } catch (error) {
      const msg = error instanceof InternalApiError && error.status === 404 && error.message.includes('signed in')
        ? `Sign in once at [${config.webHost}](${config.webUrl}) to link your Discord favorites.`
        : error instanceof Error ? error.message : 'Favorites request failed.';
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ embeds: [errorEmbed(msg)] });
      } else {
        await interaction.reply({ embeds: [errorEmbed(msg)], ephemeral: true });
      }
    }
  },
};
