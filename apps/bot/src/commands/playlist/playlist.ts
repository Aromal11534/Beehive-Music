/**
 * /playlist — Synced playlist management from Discord backed by Beehive API
 */

import { EmbedBuilder, SlashCommandBuilder, ChatInputCommandInteraction } from 'discord.js';
import { config } from '../../config';
import { MusicManager } from '../../music/MusicManager';
import { internalApi, InternalApiError } from '../../services/InternalApiService';
import { BotCommand, QueueTrack } from '../../types';
import { errorEmbed, successEmbed } from '../../utils/embeds';
import { voiceControlError } from '../../utils/voiceGuard';
import { enqueueTrackList } from '../music/play';

let musicManager: MusicManager;
export function setMusicManager(mm: MusicManager) { musicManager = mm; }

export const playlist: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('playlist')
    .setDescription('Manage and play your synced Beehive playlists')
    .addSubcommand(sub =>
      sub.setName('create').setDescription('Create a new personal playlist')
        .addStringOption(opt => opt.setName('name').setDescription('Playlist name').setRequired(true))
    )
    .addSubcommand(sub => sub.setName('list').setDescription('List your personal and server playlists'))
    .addSubcommand(sub =>
      sub.setName('add').setDescription('Add the current track to a playlist')
        .addStringOption(opt => opt.setName('name').setDescription('Playlist name or ID').setRequired(true))
    )
    .addSubcommand(sub =>
      sub.setName('remove').setDescription('Remove a track from a playlist')
        .addStringOption(opt => opt.setName('name').setDescription('Playlist name or ID').setRequired(true))
        .addIntegerOption(opt => opt.setName('position').setDescription('Track position (1-based)').setRequired(true).setMinValue(1))
    )
    .addSubcommand(sub =>
      sub.setName('load').setDescription('Load a playlist into the queue')
        .addStringOption(opt => opt.setName('name').setDescription('Playlist name or ID').setRequired(true))
        .addBooleanOption(opt => opt.setName('shuffle').setDescription('Shuffle tracks before queuing').setRequired(false))
    ),

  async execute(interaction: ChatInputCommandInteraction) {
    const subcommand = interaction.options.getSubcommand();
    const guildId = interaction.guildId!;
    const discordId = interaction.user.id;

    try {
      switch (subcommand) {
        case 'list': {
          await interaction.deferReply({ ephemeral: true });
          const playlists = await internalApi.listPlaylists(discordId, guildId);
          if (playlists.length === 0) {
            await interaction.editReply({
              embeds: [errorEmbed(`No playlists found. Use \`/playlist create\` or create one at ${config.webUrl}`)],
            });
            return;
          }
          const embed = new EmbedBuilder()
            .setColor(0xF59E0B)
            .setTitle('💿 Your Playlists')
            .setDescription(
              playlists.slice(0, 25).map((p) =>
                `• **${p.name}** (\`${p.playlist_type}\` • ID \`${p.id}\`) — **${p.track_count}** tracks`
              ).join('\n')
            )
            .setFooter({ text: 'Use /playlist load name:<playlist> to play one' });
          await interaction.editReply({ embeds: [embed] });
          return;
        }

        case 'create': {
          const name = interaction.options.getString('name', true).trim();
          await interaction.deferReply({ ephemeral: true });
          const created = await internalApi.createPlaylist(discordId, name);
          await interaction.editReply({
            embeds: [successEmbed(`Created playlist **${created.name}** (ID \`${created.id}\`).`)],
          });
          return;
        }

        case 'add': {
          const name = interaction.options.getString('name', true).trim();
          const current = musicManager.getQueue(guildId).current;
          if (!current) {
            await interaction.reply({ embeds: [errorEmbed('Nothing is playing right now.')], ephemeral: true });
            return;
          }
          await interaction.deferReply({ ephemeral: true });
          const res = await internalApi.addTrackToPlaylist(discordId, name, current, guildId);
          await interaction.editReply({
            embeds: [successEmbed(`Added **${res.track_title}** to **${res.playlist_name}**.`)],
          });
          return;
        }

        case 'remove': {
          const name = interaction.options.getString('name', true).trim();
          const position = interaction.options.getInteger('position', true);
          await interaction.deferReply({ ephemeral: true });
          const res = await internalApi.removeTrackFromPlaylist(discordId, name, position, guildId);
          await interaction.editReply({ embeds: [successEmbed(res.message)] });
          return;
        }

        case 'load': {
          const voiceErr = voiceControlError(interaction, musicManager, { requireModPermission: false });
          if (voiceErr) {
            await interaction.reply({ embeds: [errorEmbed(voiceErr)], ephemeral: true });
            return;
          }
          const name = interaction.options.getString('name', true).trim();
          const shouldShuffle = interaction.options.getBoolean('shuffle') ?? false;
          await interaction.deferReply();

          const data = await internalApi.getPlaylistTracks(discordId, name, guildId);
          if (data.tracks.length === 0) {
            await interaction.editReply({ embeds: [errorEmbed(`Playlist **${data.name}** is empty.`)] });
            return;
          }

          const queueTracks: QueueTrack[] = data.tracks.map((t) => ({
            title: t.track_title,
            author: t.track_author || 'Unknown Artist',
            url: t.track_url,
            identifier: t.track_identifier || t.track_url,
            duration: t.duration_ms || 0,
            artworkUrl: t.artwork_url || undefined,
            source: t.source || 'youtube',
            requestedBy: interaction.user.displayName,
            requestedById: discordId,
          }));
          if (shouldShuffle) {
            for (let i = queueTracks.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [queueTracks[i], queueTracks[j]] = [queueTracks[j], queueTracks[i]];
            }
          }
          await enqueueTrackList(interaction, queueTracks, { label: data.name });
          return;
        }
      }
    } catch (error) {
      const msg = error instanceof InternalApiError && error.status === 404 && error.message.includes('signed in')
        ? `Sign in once at [${config.webHost}](${config.webUrl}) to link your Discord playlists.`
        : error instanceof Error ? error.message : 'Playlist request failed.';
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ embeds: [errorEmbed(msg)] });
      } else {
        await interaction.reply({ embeds: [errorEmbed(msg)], ephemeral: true });
      }
    }
  },
};
