import {
  ButtonInteraction,
  Client,
  GuildMember,
  Message,
  StringSelectMenuInteraction,
} from 'discord.js';
import { MusicManager } from '../music/MusicManager';
import { internalApi } from '../services/InternalApiService';
import { LoopMode, QueueTrack } from '../types';
import {
  errorEmbed,
  nowPlayingResponsePayload,
  queueEmbed,
  queuePaginationRow,
  successEmbed,
  trackAddedEmbed,
} from '../utils/embeds';
import { getArtworkUrl } from '../utils/helpers';
import { searchCache } from '../utils/searchCache';
import { voiceControlError } from '../utils/voiceGuard';

const MOD_BUTTON_IDS = new Set([
  'beehive:prev',
  'beehive:toggle',
  'beehive:skip',
  'beehive:stop',
  'beehive:loop',
  'beehive:shuffle',
  'beehive:voldown',
  'beehive:volup',
]);

const lastAnnouncedMessages = new Map<string, Message>();

export async function clearPreviousAnnouncementControls(guildId: string): Promise<void> {
  const prev = lastAnnouncedMessages.get(guildId);
  if (!prev) return;
  lastAnnouncedMessages.delete(guildId);
  await prev.edit({ components: [] }).catch(() => undefined);
}

export async function announceTrackToBoundChannel(
  client: Client,
  musicManager: MusicManager,
  guildId: string
): Promise<void> {
  const settings = await internalApi.getGuildSettings(guildId, true);
  const channelId = settings?.default_text_channel_id;
  if (!channelId) return;

  const guild = client.guilds.cache.get(guildId);
  if (!guild) return;

  const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  if (!channel || !channel.isTextBased() || !('send' in channel)) return;

  const state = musicManager.getState(guildId);
  if (!state.currentTrack) return;

  await clearPreviousAnnouncementControls(guildId);
  const sent = await channel.send(nowPlayingResponsePayload(state)).catch(() => null);
  if (sent) {
    lastAnnouncedMessages.set(guildId, sent);
  }
}

export async function handleButtonInteraction(
  interaction: ButtonInteraction,
  musicManager: MusicManager
): Promise<void> {
  const { customId, guildId } = interaction;
  if (!customId.startsWith('beehive:') || !guildId) return;

  if (customId === 'beehive:queue') {
    const q = musicManager.getQueue(guildId);
    await interaction.reply({
      embeds: [queueEmbed(q.tracks, q.current, 0)],
      components: queuePaginationRow(0, q.length),
      ephemeral: true,
    });
    return;
  }

  if (customId.startsWith('beehive:qpage:')) {
    const rawPage = customId.split(':')[2] ?? '0';
    const parsedPage = Number.parseInt(rawPage, 10);
    if (Number.isNaN(parsedPage)) return;
    const q = musicManager.getQueue(guildId);
    const totalPages = Math.max(1, Math.ceil(q.length / 10));
    const safePage = Math.max(0, Math.min(parsedPage, totalPages - 1));
    await interaction.update({
      embeds: [queueEmbed(q.tracks, q.current, safePage)],
      components: queuePaginationRow(safePage, q.length),
    });
    return;
  }

  if (customId === 'beehive:refresh') {
    const state = musicManager.getState(guildId);
    if (!state.currentTrack) {
      await interaction.update({
        embeds: [errorEmbed('Playback has ended.')],
        components: [],
      });
      return;
    }
    await interaction.update(nowPlayingResponsePayload(state));
    return;
  }

  const requireMod = MOD_BUTTON_IDS.has(customId);
  const guardError = voiceControlError(interaction, musicManager, { requireModPermission: requireMod });
  if (guardError) {
    await interaction.reply({ embeds: [errorEmbed(guardError)], ephemeral: true });
    return;
  }

  switch (customId) {
    case 'beehive:toggle': {
      const stateBefore = musicManager.getState(guildId);
      if (!stateBefore.currentTrack) {
        await interaction.update({ embeds: [errorEmbed('Nothing is playing right now.')], components: [] });
        return;
      }
      const ok = stateBefore.isPaused
        ? await musicManager.resume(guildId)
        : await musicManager.pause(guildId);
      if (!ok) {
        await interaction.reply({ embeds: [errorEmbed('Could not change pause state.')], ephemeral: true });
        return;
      }
      await interaction.update(nowPlayingResponsePayload(musicManager.getState(guildId)));
      return;
    }

    case 'beehive:prev': {
      const ok = await musicManager.playPrevious(guildId);
      if (!ok) {
        await interaction.reply({ embeds: [errorEmbed('No previous track in history.')], ephemeral: true });
        return;
      }
      await interaction.update(nowPlayingResponsePayload(musicManager.getState(guildId)));
      return;
    }

    case 'beehive:skip': {
      const ok = await musicManager.skip(guildId);
      const stateAfter = musicManager.getState(guildId);
      if (!ok || !stateAfter.currentTrack) {
        await interaction.update({
          embeds: [successEmbed('Skipped — queue finished.')],
          components: [],
        });
        return;
      }
      await interaction.update(nowPlayingResponsePayload(stateAfter));
      return;
    }

    case 'beehive:stop': {
      await musicManager.disconnect(guildId);
      lastAnnouncedMessages.delete(guildId);
      await interaction.update({
        embeds: [successEmbed('Playback stopped and bot disconnected.')],
        components: [],
      });
      return;
    }

    case 'beehive:loop': {
      const currentMode = musicManager.getQueue(guildId).loopMode;
      const nextMode: LoopMode =
        currentMode === 'off' ? 'track' : currentMode === 'track' ? 'queue' : 'off';
      await musicManager.setLoopMode(guildId, nextMode);
      const stateAfter = musicManager.getState(guildId);
      if (!stateAfter.currentTrack) {
        await interaction.reply({ embeds: [successEmbed(`Loop mode set to **${nextMode}**`)], ephemeral: true });
        return;
      }
      await interaction.update(nowPlayingResponsePayload(stateAfter));
      return;
    }

    case 'beehive:shuffle': {
      const queue = musicManager.getQueue(guildId);
      if (queue.length < 2) {
        await interaction.reply({ embeds: [errorEmbed('Need at least 2 queued tracks to shuffle.')], ephemeral: true });
        return;
      }
      await musicManager.shuffleQueue(guildId);
      await interaction.reply({ embeds: [successEmbed(`Shuffled **${queue.length}** queued tracks.`)], ephemeral: true });
      return;
    }

    case 'beehive:voldown':
    case 'beehive:volup': {
      const stateBefore = musicManager.getState(guildId);
      const delta = customId === 'beehive:volup' ? 10 : -10;
      const nextVolume = Math.max(0, Math.min(200, stateBefore.volume + delta));
      const ok = await musicManager.setVolume(guildId, nextVolume);
      if (!ok) {
        await interaction.reply({ embeds: [errorEmbed('No active player to adjust volume.')], ephemeral: true });
        return;
      }
      await interaction.update(nowPlayingResponsePayload(musicManager.getState(guildId)));
      return;
    }
  }
}

export async function handleSelectMenuInteraction(
  interaction: StringSelectMenuInteraction,
  musicManager: MusicManager
): Promise<void> {
  const { customId, guildId } = interaction;
  if (!customId.startsWith('beehive:searchpick:') || !guildId) return;

  const guardError = voiceControlError(interaction, musicManager, { requireModPermission: false });
  if (guardError) {
    await interaction.reply({ embeds: [errorEmbed(guardError)], ephemeral: true });
    return;
  }

  const sessionId = customId.slice('beehive:searchpick:'.length);
  const index = Number.parseInt(interaction.values[0] ?? '-1', 10);
  const picked = searchCache.getTrack(sessionId, index);
  if (!picked) {
    await interaction.reply({
      embeds: [errorEmbed('This search list has expired. Run `/search` again.')],
      ephemeral: true,
    });
    return;
  }

  const member = interaction.member as GuildMember | null;
  const channelId = member?.voice?.channel?.id ?? interaction.guild?.voiceStates.cache.get(interaction.user.id)?.channelId;
  if (!channelId) {
    await interaction.reply({ embeds: [errorEmbed('Join a voice channel before starting playback.')], ephemeral: true });
    return;
  }

  await interaction.deferReply();
  try {
    await musicManager.joinChannel(guildId, channelId);
    const track: QueueTrack = {
      encoded: picked.encoded,
      title: picked.info.title,
      author: picked.info.author || 'Unknown Artist',
      url: picked.info.uri ?? picked.info.identifier,
      identifier: picked.info.identifier,
      duration: picked.info.length,
      artworkUrl: getArtworkUrl({
        artworkUrl: picked.info.artworkUrl,
        sourceName: picked.info.sourceName,
        identifier: picked.info.identifier,
      }),
      source: picked.info.sourceName || 'youtube',
      requestedBy: interaction.user.displayName,
      requestedById: interaction.user.id,
    };

    const queue = musicManager.getQueue(guildId);
    if (!queue.current) {
      const started = await musicManager.playTrack(guildId, track);
      if (!started) {
        await interaction.editReply({ embeds: [errorEmbed('Failed to start that track.')] });
        return;
      }
      await interaction.editReply(nowPlayingResponsePayload(musicManager.getState(guildId)));
    } else {
      if (!queue.add(track)) {
        await interaction.editReply({ embeds: [errorEmbed(`Queue limit is ${queue.maxSize} tracks.`)] });
        return;
      }
      musicManager.scheduleQueuePreload(guildId);
      await interaction.editReply({ embeds: [trackAddedEmbed(track, queue.length)] });
      await musicManager.publishState(guildId);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to play selected track.';
    await interaction.editReply({ embeds: [errorEmbed(message)] });
  }
}
