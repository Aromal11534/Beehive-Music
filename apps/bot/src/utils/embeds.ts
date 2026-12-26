/**
 * Embed and interactive component builders for Discord UI
 */

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';
import type { Track } from 'shoukaku';
import { FilterPreset, GuildPlayerState, LoopMode, QueueTrack } from '../types';

const BEEHIVE_COLOR = 0xF59E0B; // Amber

function escapeLabel(text: string): string {
  return (text || 'Unknown').replace(/[[\]()\\*_`~|]/g, '\\$&').slice(0, 120);
}

function formatTrackLink(track: Pick<QueueTrack, 'title' | 'url'>): string {
  const safeTitle = escapeLabel(track.title);
  if (track.url && /^https?:\/\//i.test(track.url)) {
    return `[${safeTitle}](${track.url})`;
  }
  return `**${safeTitle}**`;
}

export interface NowPlayingMeta {
  isPaused?: boolean;
  loopMode?: LoopMode;
  volume?: number;
  autoplay?: boolean;
  activeFilter?: FilterPreset;
  queue?: QueueTrack[];
  activeNode?: {
    name: string;
    location: string;
    dataCenter: string;
  } | null;
}

function formatDataCenterName(dc: string): string {
  const stripped = (dc || '').replace(/^(OCI|OVH|Oracle|AWS|GCP|Azure)\s+/i, '').trim();
  const normalized = stripped.toLowerCase();
  if (normalized === 'au' || normalized === 'dedicated') return 'au-sydney-1';
  if (normalized === 'bhs') return 'ca-montreal-1';
  if (normalized === 'homelab') return 'homelab';
  return stripped || dc;
}

function getEmbedArtworkUrl(track: QueueTrack): string | null {
  const url = track.artworkUrl?.trim();
  if (url && /^https?:\/\//i.test(url)) {
    // Upgrade YouTube mqdefault (320x180) to hqdefault (480x360) for crisp full-width embeds
    return url.replace(
      /^(https:\/\/img\.youtube\.com\/vi\/[^/]+\/)mqdefault\.jpg$/i,
      '$1hqdefault.jpg'
    );
  }
  if (track.source?.toLowerCase() === 'youtube' && track.identifier) {
    return `https://img.youtube.com/vi/${track.identifier}/hqdefault.jpg`;
  }
  return null;
}

function formatSourceLabel(source?: string): string {
  const v = (source || '').trim().toLowerCase();
  if (v === 'youtube' || v === 'yt') return 'YouTube';
  if (v === 'soundcloud' || v === 'sc') return 'SoundCloud';
  if (v === 'spotify') return 'Spotify';
  if (v === 'jiosaavn') return 'JioSaavn';
  if (!v) return 'Audio';
  return v.charAt(0).toUpperCase() + v.slice(1);
}

function formatUpNextField(queue: QueueTrack[]): string {
  if (queue.length === 0) {
    return 'Empty — use `/play` to queue more tracks';
  }
  const preview = queue.slice(0, 5);
  const lines = preview.map((t, i) => {
    const safeTitle = escapeLabel(t.title).slice(0, 52);
    const titlePart = t.url && /^https?:\/\//i.test(t.url)
      ? `[${safeTitle}](${t.url})`
      : safeTitle;
    const artist = (t.author || 'Unknown').slice(0, 28);
    return `\`${i + 1}.\` ${titlePart} — ${artist} · \`${formatDuration(t.duration)}\``;
  });
  const remaining = queue.length - preview.length;
  if (remaining > 0) {
    lines.push(`*+${remaining} more in queue*`);
  }
  return lines.join('\n').slice(0, 1024);
}

export function nowPlayingEmbed(
  track: QueueTrack,
  _position: number = 0,
  meta: NowPlayingMeta = {}
): EmbedBuilder {
  const durationStr = formatDuration(track.duration);

  const loopLabels: Record<LoopMode, string> = {
    off: 'Off',
    track: 'Track',
    queue: 'Queue',
  };

  const footerParts: string[] = [];
  if (meta.activeNode) {
    const dc = formatDataCenterName(meta.activeNode.dataCenter);
    footerParts.push(
      meta.activeNode.location && meta.activeNode.location !== dc
        ? `${meta.activeNode.location} (${dc})`
        : dc
    );
  }
  footerParts.push(`Vol ${meta.volume ?? 80}%`);
  footerParts.push(`Loop: ${loopLabels[meta.loopMode ?? 'off']}`);
  if (meta.autoplay) footerParts.push('Autoplay');
  if (meta.activeFilter && meta.activeFilter !== 'off') footerParts.push(`Filter: ${meta.activeFilter}`);

  const embed = new EmbedBuilder()
    .setColor(meta.isPaused ? 0x52525B : BEEHIVE_COLOR)
    .setAuthor({
      name: meta.isPaused ? 'PAUSED' : 'NOW PLAYING',
    })
    .setTitle((track.title || 'Unknown Track').slice(0, 256))
    .setDescription(track.author || 'Unknown Artist')
    .addFields(
      { name: 'Duration', value: durationStr, inline: true },
      { name: 'Requested by', value: track.requestedBy || 'Listener', inline: true },
      { name: 'Source', value: formatSourceLabel(track.source), inline: true },
      { name: 'Up Next', value: formatUpNextField(meta.queue ?? []), inline: false },
    )
    .setFooter({ text: footerParts.join('  •  ') });

  if (track.url && /^https?:\/\//i.test(track.url)) {
    embed.setURL(track.url);
  }

  const artworkUrl = getEmbedArtworkUrl(track);
  if (artworkUrl) {
    embed.setImage(artworkUrl);
  }

  return embed;
}

export function playbackControlRows(
  state: Pick<GuildPlayerState, 'isPaused' | 'loopMode' | 'currentTrack'>,
  disabled = false
): ActionRowBuilder<ButtonBuilder>[] {
  const hasTrack = Boolean(state.currentTrack) && !disabled;
  const loopLabel =
    state.loopMode === 'track' ? 'Loop: Track' : state.loopMode === 'queue' ? 'Loop: Queue' : 'Loop: Off';

  const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('beehive:prev')
      .setLabel('Prev')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!hasTrack),
    new ButtonBuilder()
      .setCustomId('beehive:toggle')
      .setLabel(state.isPaused ? 'Resume' : 'Pause')
      .setStyle(state.isPaused ? ButtonStyle.Success : ButtonStyle.Primary)
      .setDisabled(!hasTrack),
    new ButtonBuilder()
      .setCustomId('beehive:skip')
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!hasTrack),
    new ButtonBuilder()
      .setCustomId('beehive:stop')
      .setLabel('Stop')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('beehive:loop')
      .setLabel(loopLabel)
      .setStyle(state.loopMode === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success)
      .setDisabled(disabled),
  );

  const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('beehive:shuffle')
      .setLabel('Shuffle')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('beehive:voldown')
      .setLabel('Vol -')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!hasTrack),
    new ButtonBuilder()
      .setCustomId('beehive:volup')
      .setLabel('Vol +')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!hasTrack),
    new ButtonBuilder()
      .setCustomId('beehive:queue')
      .setLabel('Queue')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId('beehive:refresh')
      .setLabel('Refresh')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );

  return [row1, row2];
}

export function nowPlayingResponsePayload(state: GuildPlayerState, disabled = false) {
  if (!state.currentTrack) {
    return {
      embeds: [errorEmbed('Nothing is playing right now.')],
      components: [],
    };
  }
  return {
    embeds: [
      nowPlayingEmbed(state.currentTrack, state.positionMs, {
        isPaused: state.isPaused,
        loopMode: state.loopMode,
        volume: state.volume,
        autoplay: state.autoplay,
        activeFilter: state.activeFilter,
        queue: state.queue,
        activeNode: state.activeNode,
      }),
    ],
    components: playbackControlRows(state, disabled),
  };
}

export function queueEmbed(queue: QueueTrack[], current: QueueTrack | null, page: number = 0): EmbedBuilder {
  const pageSize = 10;
  const totalPages = Math.max(1, Math.ceil(queue.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * pageSize;
  const pageQueue = queue.slice(start, start + pageSize);

  const embed = new EmbedBuilder()
    .setColor(BEEHIVE_COLOR)
    .setTitle('📋 Queue')
    .setFooter({ text: `Page ${safePage + 1}/${totalPages} • ${queue.length} queued track(s)` });

  if (current) {
    embed.setDescription(`**Now Playing:** ${formatTrackLink(current)} (\`${formatDuration(current.duration)}\`)`);
  }

  if (pageQueue.length > 0) {
    const list = pageQueue
      .map((t, i) => `\`${start + i + 1}.\` ${formatTrackLink(t)} — \`${formatDuration(t.duration)}\``)
      .join('\n');
    embed.addFields({ name: 'Up Next', value: list.slice(0, 1024) });
  } else {
    embed.addFields({ name: 'Queue', value: 'Empty — use `/play` or `/search` to add tracks!' });
  }

  return embed;
}

export function queuePaginationRow(page: number, totalItems: number): ActionRowBuilder<ButtonBuilder>[] {
  const totalPages = Math.max(1, Math.ceil(totalItems / 10));
  if (totalPages <= 1) return [];
  const safePage = Math.max(0, Math.min(page, totalPages - 1));

  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`beehive:qpage:${safePage - 1}`)
        .setLabel('Prev')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage <= 0),
      new ButtonBuilder()
        .setCustomId('beehive:qpage:info')
        .setLabel(`Page ${safePage + 1} / ${totalPages}`)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true),
      new ButtonBuilder()
        .setCustomId(`beehive:qpage:${safePage + 1}`)
        .setLabel('Next')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage + 1 >= totalPages),
    ),
  ];
}

export function searchSelectRow(sessionId: string, tracks: Track[]): ActionRowBuilder<StringSelectMenuBuilder> {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`beehive:searchpick:${sessionId}`)
    .setPlaceholder('Select a track to play or queue...')
    .addOptions(
      tracks.slice(0, 10).map((t, idx) => ({
        label: `${idx + 1}. ${t.info.title}`.slice(0, 100),
        description: `${t.info.author || 'Unknown'} • ${formatDuration(t.info.length)}`.slice(0, 100),
        value: String(idx),
      }))
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

export function trackAddedEmbed(track: QueueTrack, position: number): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(BEEHIVE_COLOR)
    .setTitle('✅ Added to Queue')
    .setDescription(`**${formatTrackLink(track)}**`)
    .addFields(
      { name: 'Artist', value: track.author || 'Unknown', inline: true },
      { name: 'Duration', value: formatDuration(track.duration), inline: true },
      { name: 'Position', value: `#${position}`, inline: true },
    )
    .setThumbnail(track.artworkUrl && /^https?:\/\//i.test(track.artworkUrl) ? track.artworkUrl : null);
}

export function errorEmbed(message: string): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(0xEF4444)
    .setTitle('❌ Error')
    .setDescription(message);
}

export function successEmbed(message: string): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(0x10B981)
    .setDescription(`✅ ${message}`);
}

export function formatDuration(ms: number): string {
  if (!ms) return '0:00';
  const seconds = Math.floor(ms / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
}
