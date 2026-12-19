/**
 * /help & /status — Bot commands overview and live diagnostics
 */

import { SlashCommandBuilder, ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { config } from '../../config';
import { MusicManager } from '../../music/MusicManager';
import { BotCommand } from '../../types';

let musicManager: MusicManager;
export function setMusicManager(mm: MusicManager) { musicManager = mm; }

export const help: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('Show all Beehive bot commands and facilities'),

  async execute(interaction: ChatInputCommandInteraction) {
    const embed = new EmbedBuilder()
      .setColor(0xF59E0B)
      .setTitle('🐝 Beehive — Commands & Facilities')
      .setDescription(`Music bot & synced web player at [${config.webHost}](${config.webUrl})`)
      .addFields(
        {
          name: '🎵 Playback & Discovery',
          value: '`/play` `/playnext` `/search` *(interactive menu)* `/nowplaying` `/join` `/status`',
        },
        {
          name: '🎛️ Playback Controls *(Drag/Disconnect, Server Mute, Server Deafen, or Kick perms)*',
          value: '`/pause` `/resume` `/skip` `/previous` `/replay` `/stop` `/leave` `/volume` `/seek` `/autoplay` `/filter`\n*Also available as interactive buttons on Now Playing cards!*',
        },
        {
          name: '📋 Queue & History',
          value: '`/queue` `/history` `/shuffle` `/loop` `/clear` `/remove` `/move` `/jump` `/removedupes`',
        },
        {
          name: '💿 Playlists & Favorites *(Synced with Web Portal)*',
          value: '`/playlist list|create|add|remove|load` • `/favorites list|add|remove|play`',
        },
        {
          name: '⚙️ Server Settings',
          value: '`/server-player settings` `/server-player bind` `/server-player unbind` `/server-player defaults`',
        },
        {
          name: '🌐 Web Portal',
          value: `[Open Beehive Web Player](${config.webUrl})`,
        },
      )
      .setFooter({ text: `Beehive Music Bot • ${config.webHost}` });

    await interaction.reply({ embeds: [embed], ephemeral: true });
  },
};

export const status: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('status')
    .setDescription('Check bot ping, audio engine status, and web portal link'),

  async execute(interaction: ChatInputCommandInteraction) {
    const client = interaction.client;
    const nodes = [...musicManager.shoukaku.nodes.values()];
    const connectedNodes = nodes.filter((n) => n.state === 1).length;
    const activePlayers = [...musicManager.queues.values()].filter((q) => q.current !== null).length;
    const guildState = interaction.guildId ? musicManager.getState(interaction.guildId) : null;

    const embed = new EmbedBuilder()
      .setColor(connectedNodes > 0 ? 0x10B981 : 0xEF4444)
      .setTitle('📡 Beehive Bot Status')
      .addFields(
        { name: 'Discord Ping', value: `${Math.max(0, Math.round(client.ws.ping))} ms`, inline: true },
        { name: 'Audio Nodes', value: `${connectedNodes}/${nodes.length} online`, inline: true },
        { name: 'Active Streams', value: String(activePlayers), inline: true },
        {
          name: 'This Server',
          value: guildState?.currentTrack
            ? `${guildState.isPaused ? 'Paused' : 'Playing'}: **${guildState.currentTrack.title}** (${guildState.queue.length} queued)`
            : 'Idle',
          inline: false,
        },
        { name: 'Web Portal', value: `[${config.webHost}](${config.webUrl})`, inline: false },
      )
      .setFooter({ text: `Serving ${client.guilds.cache.size} server(s)` });

    await interaction.reply({ embeds: [embed], ephemeral: true });
  },
};
