/**
 * TypeScript interfaces and types for the bot
 */

import {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
  SlashCommandSubcommandsOnlyBuilder,
} from 'discord.js';

export interface BotCommand {
  data: SlashCommandBuilder | SlashCommandOptionsOnlyBuilder | SlashCommandSubcommandsOnlyBuilder;
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
  autocomplete?: (interaction: AutocompleteInteraction) => Promise<void>;
}

export interface QueueTrack {
  queueId?: string;
  encoded?: string;
  title: string;
  author: string;
  url: string;
  identifier: string;
  duration: number;
  artworkUrl?: string;
  source: string;
  requestedBy: string;
  requestedById?: string;
  maxDurationMs?: number;
  preloadedAt?: number;
  preloadedMaxDurationMs?: number;
}

export type LoopMode = 'off' | 'track' | 'queue';
export type FilterPreset = 'off' | 'bassboost' | 'nightcore' | 'vaporwave' | '8d' | 'karaoke' | 'lofi';

export interface GuildPlayerState {
  guildId: string;
  isPlaying: boolean;
  isPaused: boolean;
  isBuffering: boolean;
  bufferProgress: number;
  preloadMode: boolean;
  currentTrack: QueueTrack | null;
  positionMs: number;
  volume: number;
  loopMode: LoopMode;
  autoplay: boolean;
  activeFilter: FilterPreset;
  queue: QueueTrack[];
  activeNode?: {
    name: string;
    location: string;
    dataCenter: string;
  } | null;
}
