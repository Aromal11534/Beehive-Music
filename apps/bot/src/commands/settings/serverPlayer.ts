/**
 * /server-player — Server player configuration & bound announcement channel
 */

import {
  ChannelType,
  ChatInputCommandInteraction,
  EmbedBuilder,
  GuildMember,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { config } from '../../config';
import { internalApi } from '../../services/InternalApiService';
import { BotCommand } from '../../types';
import { errorEmbed, successEmbed } from '../../utils/embeds';
import { hasPlaybackControlPermission, PLAYBACK_MOD_PERMISSION_MESSAGE } from '../../utils/voiceGuard';

function canConfigureServerPlayer(interaction: ChatInputCommandInteraction): boolean {
  const member = interaction.member as GuildMember | null;
  if (!member) return false;
  if (member.permissions?.has?.(PermissionFlagsBits.ManageGuild)) return true;
  return hasPlaybackControlPermission(member, member.voice?.channel ?? null);
}

export const serverPlayer: BotCommand = {
  data: new SlashCommandBuilder()
    .setName('server-player')
    .setDescription('Configure server music defaults and Now Playing channel')
    .addSubcommand(sub =>
      sub.setName('settings').setDescription('View current server player settings')
    )
    .addSubcommand(sub =>
      sub.setName('bind').setDescription('Bind Now Playing cards & buttons to a text channel')
        .addChannelOption(opt =>
          opt.setName('channel')
            .setDescription('Text channel to post Now Playing cards in')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        )
    )
    .addSubcommand(sub =>
      sub.setName('unbind').setDescription('Clear the bound Now Playing text channel')
    )
    .addSubcommand(sub =>
      sub.setName('defaults').setDescription('Update server playback defaults')
        .addIntegerOption(opt => opt.setName('volume').setDescription('Default volume (0-200)').setMinValue(0).setMaxValue(200))
        .addStringOption(opt =>
          opt.setName('loop').setDescription('Default loop mode')
            .addChoices({ name: 'Off', value: 'off' }, { name: 'Track', value: 'track' }, { name: 'Queue', value: 'queue' })
        )
        .addBooleanOption(opt => opt.setName('autoplay').setDescription('Default autoplay enabled'))
    ),

  async execute(interaction: ChatInputCommandInteraction) {
    const subcommand = interaction.options.getSubcommand();
    const guildId = interaction.guildId!;

    if (subcommand === 'settings') {
      await interaction.deferReply({ ephemeral: true });
      const settings = await internalApi.getGuildSettings(guildId, false);
      if (!settings) {
        await interaction.editReply({ embeds: [errorEmbed('Could not load server settings.')] });
        return;
      }
      const boundText = settings.default_text_channel_id ? `<#${settings.default_text_channel_id}>` : 'Not bound';
      const embed = new EmbedBuilder()
        .setColor(0xF59E0B)
        .setTitle('⚙️ Server Player Settings')
        .addFields(
          { name: 'Bound Channel', value: boundText, inline: true },
          { name: 'Default Volume', value: `${settings.default_volume}%`, inline: true },
          { name: 'Default Loop', value: settings.loop_mode, inline: true },
          { name: 'Default Autoplay', value: settings.autoplay_enabled ? 'On' : 'Off', inline: true },
          { name: 'Max Queue Size', value: String(settings.max_queue_size ?? 500), inline: true },
          { name: 'Web Portal', value: `[${config.webHost}](${config.webUrl})`, inline: true },
        );
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    if (!canConfigureServerPlayer(interaction)) {
      await interaction.reply({ embeds: [errorEmbed(PLAYBACK_MOD_PERMISSION_MESSAGE)], ephemeral: true });
      return;
    }

    if (subcommand === 'bind') {
      const channel = interaction.options.getChannel('channel', true);
      await interaction.deferReply({ ephemeral: true });
      await internalApi.updateGuildSettings(guildId, { default_text_channel_id: channel.id });
      await interaction.editReply({
        embeds: [successEmbed(`Bound Now Playing cards & controls to <#${channel.id}>.`)],
      });
      return;
    }

    if (subcommand === 'unbind') {
      await interaction.deferReply({ ephemeral: true });
      await internalApi.updateGuildSettings(guildId, { default_text_channel_id: null });
      await interaction.editReply({
        embeds: [successEmbed('Unbound the Now Playing announcement channel.')],
      });
      return;
    }

    if (subcommand === 'defaults') {
      const volume = interaction.options.getInteger('volume');
      const loop = interaction.options.getString('loop') as 'off' | 'track' | 'queue' | null;
      const autoplay = interaction.options.getBoolean('autoplay');
      if (volume === null && loop === null && autoplay === null) {
        await interaction.reply({ embeds: [errorEmbed('Specify at least one setting (`volume`, `loop`, or `autoplay`).')], ephemeral: true });
        return;
      }
      await interaction.deferReply({ ephemeral: true });
      await internalApi.updateGuildSettings(guildId, {
        ...(volume !== null ? { default_volume: volume } : {}),
        ...(loop !== null ? { loop_mode: loop } : {}),
        ...(autoplay !== null ? { autoplay_enabled: autoplay } : {}),
      });
      await interaction.editReply({
        embeds: [successEmbed(`Updated server defaults. View anytime at [${config.webHost}](${config.webUrl}).`)],
      });
    }
  },
};
