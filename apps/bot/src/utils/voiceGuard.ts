import {
  Guild,
  GuildMember,
  PermissionFlagsBits,
  PermissionsBitField,
  VoiceBasedChannel,
} from 'discord.js';
import { MusicManager } from '../music/MusicManager';

export const PLAYBACK_MOD_PERMISSIONS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.MoveMembers, // Covers Drag Members & Disconnect Members
  PermissionFlagsBits.MuteMembers, // Server Mute
  PermissionFlagsBits.DeafenMembers, // Server Deafen
  PermissionFlagsBits.KickMembers, // Kick Members
] as const;

export const PLAYBACK_MOD_PERMISSION_MESSAGE =
  'Only members with Drag/Disconnect (Move Members), Server Mute, Server Deafen, or Kick permissions can control playback.';

export const SERVER_ADMIN_PERMISSIONS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
] as const;

export const SERVER_PLAYLIST_VOICE_MOD_PERMISSIONS = [
  PermissionFlagsBits.MoveMembers, // Drag & Disconnect
  PermissionFlagsBits.DeafenMembers, // Server Deafen
  PermissionFlagsBits.MuteMembers, // Server Mute
] as const;

type GuardInteraction = {
  guildId: string | null;
  guild?: Guild | null;
  member: GuildMember | { permissions?: unknown; voice?: { channelId?: string | null; channel?: VoiceBasedChannel | null } | null } | unknown;
  user?: { id?: string };
};

function hasAnyModBit(permissions: unknown): boolean {
  if (!permissions) return false;
  if (
    typeof permissions === 'object' &&
    'any' in permissions &&
    typeof (permissions as { any: unknown }).any === 'function'
  ) {
    return (permissions as PermissionsBitField).any(PLAYBACK_MOD_PERMISSIONS);
  }
  if (typeof permissions === 'string' || typeof permissions === 'bigint' || typeof permissions === 'number') {
    try {
      const bitfield = new PermissionsBitField(BigInt(permissions));
      return bitfield.any(PLAYBACK_MOD_PERMISSIONS);
    } catch {
      return false;
    }
  }
  return false;
}

export function hasPlaybackControlPermission(
  member: GuardInteraction['member'],
  voiceChannel?: VoiceBasedChannel | null
): boolean {
  const candidate = member as { permissions?: unknown } | null;
  if (hasAnyModBit(candidate?.permissions)) {
    return true;
  }
  if (voiceChannel && candidate && 'id' in candidate) {
    const channelPerms = voiceChannel.permissionsFor?.(candidate as GuildMember);
    if (hasAnyModBit(channelPerms)) {
      return true;
    }
  }
  return false;
}

export function voiceControlError(
  interaction: GuardInteraction,
  musicManager: MusicManager,
  options: { requireModPermission?: boolean } = {}
): string | null {
  const guildId = interaction.guildId;
  const userId = interaction.user?.id;
  const cachedMember = guildId && userId
    ? interaction.guild?.members?.cache?.get(userId) ?? null
    : null;
  const member = cachedMember ?? (interaction.member as {
    permissions?: unknown;
    voice?: { channelId?: string | null; channel?: VoiceBasedChannel | null } | null;
  } | null);

  const cachedVoiceState = guildId && userId
    ? interaction.guild?.voiceStates?.cache?.get(userId) ?? null
    : null;
  const memberChannel = member?.voice?.channel ?? cachedVoiceState?.channel ?? null;
  const memberChannelId = member?.voice?.channelId ?? memberChannel?.id ?? cachedVoiceState?.channelId ?? null;

  if (!memberChannelId) {
    return 'Join a voice channel before controlling playback.';
  }

  const activeChannelId = guildId
    ? musicManager.shoukaku.connections.get(guildId)?.channelId
    : undefined;
  if (activeChannelId && activeChannelId !== memberChannelId) {
    return 'You must be in the same voice channel as the bot.';
  }

  if (options.requireModPermission && !hasPlaybackControlPermission(member, memberChannel)) {
    return PLAYBACK_MOD_PERMISSION_MESSAGE;
  }

  return null;
}

function toBitField(permissions: unknown): PermissionsBitField | null {
  if (!permissions) return null;
  if (permissions instanceof PermissionsBitField) return permissions;
  if (
    typeof permissions === 'object' &&
    'has' in permissions &&
    'any' in permissions &&
    typeof (permissions as { has: unknown }).has === 'function' &&
    typeof (permissions as { any: unknown }).any === 'function'
  ) {
    return permissions as PermissionsBitField;
  }
  if (typeof permissions === 'string' || typeof permissions === 'bigint' || typeof permissions === 'number') {
    try {
      return new PermissionsBitField(BigInt(permissions));
    } catch {
      return null;
    }
  }
  return null;
}

export async function resolveServerPlaylistRole(
  guild: Pick<Guild, 'ownerId'> & {
    members?: {
      cache?: { get(id: string): GuildMember | undefined };
      fetch?(options: string | { user: string; force?: boolean }): Promise<GuildMember>;
    };
  },
  discordUserId: string
): Promise<'admin' | 'dj' | 'viewer'> {
  if (!discordUserId) return 'viewer';
  if (guild.ownerId && guild.ownerId === discordUserId) {
    return 'admin';
  }

  // Always force-refresh from Discord so recently granted/revoked role permissions
  // take effect immediately instead of relying on stale member cache entries.
  const fetched = guild.members?.fetch
    ? await guild.members.fetch({ user: discordUserId, force: true }).catch(() => null)
    : null;
  const member = fetched ?? guild.members?.cache?.get(discordUserId) ?? null;
  const bitfield = toBitField(member?.permissions);
  if (!bitfield) return 'viewer';

  if (bitfield.any(SERVER_ADMIN_PERMISSIONS)) {
    return 'admin';
  }
  if (bitfield.has(SERVER_PLAYLIST_VOICE_MOD_PERMISSIONS)) {
    return 'dj';
  }
  return 'viewer';
}
