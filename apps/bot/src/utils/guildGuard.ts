import { AuditLogEvent, Guild } from 'discord.js';

export interface BotAddVerdict {
  allowed: boolean;
  reason: string;
  inviterId?: string | null;
}

type AuditLogEntryLike = {
  targetId?: string | null;
  target?: { id?: string | null } | null;
  executorId?: string | null;
};

export interface GuildAuditLike {
  id: string;
  name: string;
  ownerId: string;
  fetchAuditLogs(options: { type: AuditLogEvent; limit: number }): Promise<{
    entries: {
      values(): Iterable<AuditLogEntryLike>;
    };
  }>;
}

/** Verify whether the Discord user who added the bot is listed in ADMIN_DISCORD_IDS. */
export async function isAuthorizedBotAdd(
  guild: Pick<Guild, 'id' | 'name' | 'ownerId' | 'fetchAuditLogs'> | GuildAuditLike,
  botUserId: string | null | undefined,
  adminDiscordIds: string[],
  retryDelayMs = 1000
): Promise<BotAddVerdict> {
  if (adminDiscordIds.length === 0) {
    return { allowed: true, reason: 'no_admin_restriction' };
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const logs = await guild.fetchAuditLogs({
        type: AuditLogEvent.BotAdd,
        limit: 5,
      });
      for (const entry of logs.entries.values()) {
        const targetId = entry.targetId ?? entry.target?.id ?? null;
        if (botUserId && targetId && targetId !== botUserId) continue;
        if (!entry.executorId) continue;

        if (adminDiscordIds.includes(entry.executorId)) {
          return {
            allowed: true,
            reason: 'authorized_inviter',
            inviterId: entry.executorId,
          };
        }
        return {
          allowed: false,
          reason: 'unauthorized_inviter',
          inviterId: entry.executorId,
        };
      }
    } catch {
      break;
    }

    if (attempt === 0 && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  if (guild.ownerId && adminDiscordIds.includes(guild.ownerId)) {
    return {
      allowed: true,
      reason: 'authorized_owner_fallback',
      inviterId: guild.ownerId,
    };
  }

  return {
    allowed: false,
    reason: 'unauthorized_or_unverified_inviter',
    inviterId: null,
  };
}
