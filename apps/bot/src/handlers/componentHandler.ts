import {
  ButtonInteraction,
  Client,
  GuildMember,
  Message,
  StringSelectMenuInteraction,
} from 'discord.js';
import { MusicManager } from '../music/MusicManager';
import { internalApi } from '../services/InternalApiService';
import { GuildPlayerState, LoopMode, QueueTrack } from '../types';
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
const lastAnnouncedSignatures = new Map<string, string>();
const fallbackTextChannels = new Map<string, string>();
const announceOps = new Map<string, Promise<void>>();

export function setFallbackTextChannel(guildId: string, channelId: string): void {
  fallbackTextChannels.set(guildId, channelId);
}

export async function registerAnnouncementMessage(
  guildId: string,
  message: Message | null | undefined,
  state: GuildPlayerState
): Promise<void> {
  if (!message) return;
  await runAnnounceOp(guildId, async () => {
    const prev = lastAnnouncedMessages.get(guildId);
    if (prev && prev.id !== message.id) {
      try {
        await prev.delete();
      } catch {
        await prev.edit({ components: [] }).catch(() => undefined);
      }
    }
    lastAnnouncedMessages.set(guildId, message);
    fallbackTextChannels.set(guildId, message.channelId);
    lastAnnouncedSignatures.set(guildId, buildAnnouncementSignature(state));
  });
}

function runAnnounceOp(guildId: string, fn: () => Promise<void>): Promise<void> {
  const prev = announceOps.get(guildId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  announceOps.set(guildId, next);
  void next.finally(() => {
    if (announceOps.get(guildId) === next) announceOps.delete(guildId);
  });
  return next;
}

function buildAnnouncementSignature(state: GuildPlayerState): string {
  if (!state.currentTrack) return '';
  const trackKey = state.currentTrack.identifier || state.currentTrack.url || state.currentTrack.title;
  const next5 = state.queue
    .slice(0, 5)
    .map((t) => t.queueId || t.identifier || t.title)
    .join(',');
  return [
    trackKey,
    state.isPaused ? '1' : '0',
    state.loopMode,
    state.volume,
    state.autoplay ? '1' : '0',
    state.activeFilter,
    state.activeNode?.name || '',
    state.queue.length,
    next5,
  ].join('|');
}

export async function clearPreviousAnnouncementControls(guildId: string): Promise<void> {
  const prev = lastAnnouncedMessages.get(guildId);
  lastAnnouncedSignatures.delete(guildId);
  if (!prev) return;
  lastAnnouncedMessages.delete(guildId);
  try {
    await prev.delete();
  } catch {
    // Fallback if bot lacks Manage Messages permission
    await prev.edit({ components: [] }).catch(() => undefined);
  }
}

export async function announceTrackToBoundChannel(
  client: Client,
  musicManager: MusicManager,
  guildId: string
): Promise<void> {
  await runAnnounceOp(guildId, async () => {
    const settings = await internalApi.getGuildSettings(guildId, true);
    const channelId = settings?.default_text_channel_id || fallbackTextChannels.get(guildId);
    if (!channelId) return;

    const guild = client.guilds.cache.get(guildId);
    if (!guild) return;

    const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel || !channel.isTextBased() || !('send' in channel)) return;

    const state = musicManager.getState(guildId);
    if (!state.currentTrack) {
      await clearPreviousAnnouncementControls(guildId);
      return;
    }

    // If a fresh /play reply already posted this exact track very recently, don't double-post it
    const existing = lastAnnouncedMessages.get(guildId);
    const currTrackKey = state.currentTrack.identifier || state.currentTrack.url || state.currentTrack.title;
    const prevTrackKey = (lastAnnouncedSignatures.get(guildId) || '').split('|')[0];
    if (existing && prevTrackKey === currTrackKey && Date.now() - existing.createdTimestamp < 15_000) {
      return;
    }

    await clearPreviousAnnouncementControls(guildId);
    const sent = await channel.send(nowPlayingResponsePayload(state)).catch(() => null);
    if (sent) {
      lastAnnouncedMessages.set(guildId, sent);
      lastAnnouncedSignatures.set(guildId, buildAnnouncementSignature(state));
    }
  });
}

export async function syncBoundChannelAnnouncement(
  guildId: string,
  state: GuildPlayerState
): Promise<void> {
  const prev = lastAnnouncedMessages.get(guildId);
  if (!prev) return;

  if (!state.currentTrack) {
    await runAnnounceOp(guildId, () => clearPreviousAnnouncementControls(guildId));
    return;
  }

  const sig = buildAnnouncementSignature(state);
  if (lastAnnouncedSignatures.get(guildId) === sig) return;

  // Only edit in-place when it is still the same track (new tracks get announced cleanly)
  const prevSig = lastAnnouncedSignatures.get(guildId) || '';
  const prevTrack = prevSig.split('|')[0];
  const currTrack = sig.split('|')[0];
  if (prevTrack && prevTrack !== currTrack) return;

  lastAnnouncedSignatures.set(guildId, sig);
  await runAnnounceOp(guildId, async () => {
    const msg = lastAnnouncedMessages.get(guildId);
    if (!msg) return;
    await msg.edit(nowPlayingResponsePayload(state)).catch((err: unknown) => {
      const code = (err as { code?: number } | null)?.code;
      if (code === 10008) {
        // Message was deleted manually
        lastAnnouncedMessages.delete(guildId);
        lastAnnouncedSignatures.delete(guildId);
      }
    });
  });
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
      const isBoundMsg = interaction.message.id === lastAnnouncedMessages.get(guildId)?.id;
      const ok = await musicManager.skip(guildId);
      const stateAfter = musicManager.getState(guildId);
      if (!ok || !stateAfter.currentTrack) {
        if (isBoundMsg) {
          await interaction.deferUpdate().catch(() => undefined);
          await clearPreviousAnnouncementControls(guildId);
        } else {
          await interaction.update({
            embeds: [successEmbed('Skipped — queue finished.')],
            components: [],
          });
        }
        return;
      }
      await interaction.update(nowPlayingResponsePayload(stateAfter));
      return;
    }

    case 'beehive:stop': {
      const isBoundMsg = interaction.message.id === lastAnnouncedMessages.get(guildId)?.id;
      if (isBoundMsg) {
        await interaction.deferUpdate().catch(() => undefined);
        await musicManager.disconnect(guildId);
        await clearPreviousAnnouncementControls(guildId);
      } else {
        await musicManager.disconnect(guildId);
        await clearPreviousAnnouncementControls(guildId);
        await interaction.update({
          embeds: [successEmbed('Playback stopped and bot disconnected.')],
          components: [],
        });
      }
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
      const nextVolume = Math.max(0, Math.min(100, stateBefore.volume + delta));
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

  const sessionErr = musicManager.getActiveSessionConflictError(guildId, interaction.user.id);
  if (sessionErr) {
    await interaction.reply({ embeds: [errorEmbed(sessionErr)], ephemeral: true });
    return;
  }

  await interaction.deferReply();
  try {
    await musicManager.joinChannel(guildId, channelId);
    musicManager.claimSessionOwner(guildId, interaction.user.id);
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
      const sent = await interaction.editReply(nowPlayingResponsePayload(musicManager.getState(guildId))).catch(() => null);
      if (sent) {
        await registerAnnouncementMessage(guildId, sent, musicManager.getState(guildId));
      }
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
