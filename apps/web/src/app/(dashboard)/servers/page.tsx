'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/context/AuthContext';
import type { GuildAccess } from '@/lib/types';
import { Icon } from '@/components/icons';
import Link from 'next/link';
import { useGuilds } from '@/context/GuildContext';

const DISCORD_BOT_PERMISSIONS = '8';

function getDiscordInviteUrl() {
  const clientId = process.env.NEXT_PUBLIC_DISCORD_CLIENT_ID;
  if (!clientId) return null;

  const params = new URLSearchParams({
    client_id: clientId,
    permissions: DISCORD_BOT_PERMISSIONS,
    scope: 'bot applications.commands',
  });

  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

export default function ServersPage() {
  const { user } = useAuth();
  const [guilds, setGuilds] = useState<GuildAccess[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<number | null>(null);
  const { removeGuild: removeGuildFromContext } = useGuilds();
  const inviteUrl = user?.is_admin ? getDiscordInviteUrl() : null;

  useEffect(() => {
    let cancelled = false;
    void api.get<GuildAccess[]>('/guilds/my').then((data) => {
      if (!cancelled) setGuilds(Array.isArray(data) ? data : []);
    }).catch((error: unknown) => {
      if (!cancelled) setLoadError(error instanceof Error ? error.message : 'Failed to load servers.');
    }).finally(() => {
      if (!cancelled) setIsLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  const retryLoad = async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const data = await api.get<GuildAccess[]>('/guilds/my');
      setGuilds(Array.isArray(data) ? data : []);
    } catch (error: unknown) {
      setLoadError(error instanceof Error ? error.message : 'Failed to load servers.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRemoveBot = async (guildId: number) => {
    if (!window.confirm('Are you sure you want to remove the bot from this server?')) return;
    setRemovingId(guildId);
    try {
      await api.post(`/guilds/${guildId}/leave`);
      setGuilds((prev) => prev.filter((g) => g.guild_id !== guildId));
      removeGuildFromContext(guildId);
    } catch (e: unknown) {
      alert(`Failed to remove bot: ${e instanceof Error ? e.message : 'Unknown error'}`);
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <div className="space-y-6 animate-slide-up">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-zinc-100 tracking-tight">Servers</h1>
          <p className="text-sm text-zinc-500 mt-1">
            {user?.is_admin
              ? 'Connect Beehive to Discord servers where you have permission to add apps.'
              : 'Discord servers connected to Beehive.'}
          </p>
        </div>
        {user?.is_admin ? (
          <div className="flex items-center gap-3">
            {inviteUrl ? (
              <a
                href={inviteUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-amber-500 to-amber-600 px-4 py-2.5 text-sm font-semibold text-zinc-950 shadow-lg shadow-amber-500/10 transition hover:from-amber-400 hover:to-amber-500"
              >
                <Icon name="server" className="h-4 w-4" />
                Add to Discord
              </a>
            ) : (
              <button
                type="button"
                disabled
                title="Set NEXT_PUBLIC_DISCORD_CLIENT_ID to enable Discord invites."
                className="inline-flex cursor-not-allowed items-center justify-center gap-2 rounded-xl bg-zinc-800 px-4 py-2.5 text-sm font-semibold text-zinc-500"
              >
                <Icon name="server" className="h-4 w-4" />
                Add to Discord
              </button>
            )}
          </div>
        ) : null}
      </div>

      {loadError ? (
        <div className="rounded-xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-200">{loadError}</div>
      ) : null}

      {isLoading ? (
        <div className="flex h-48 items-center justify-center text-zinc-400"><Icon name="loader" className="mr-2 h-5 w-5 animate-spin" /> Loading servers...</div>
      ) : loadError && guilds.length === 0 ? (
        <div className="glass-card p-12 text-center">
          <h2 className="text-xl font-semibold text-zinc-300">Could not load servers</h2>
          <p className="mt-2 text-zinc-500">Check the API connection and try again.</p>
          <button onClick={() => void retryLoad()} className="mt-5 rounded-full bg-white/10 px-4 py-2 text-sm font-semibold text-white transition hover:bg-white/15">Try again</button>
        </div>
      ) : guilds.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {guilds.map((access) => (
            <div key={access.id} className="glass-card p-5 hover:border-amber-500/20 transition-colors">
              <div className="flex items-center gap-3 mb-3">
                <div className="w-12 h-12 rounded-xl bg-zinc-800 flex items-center justify-center text-xl"><Icon name="server" className="h-6 w-6 text-amber-400" /></div>
                <div>
                  <h3 className="font-semibold text-zinc-200">{access.guild?.name || 'Unknown Server'}</h3>
                  <p className="text-xs text-zinc-500">Role: {access.role}</p>
                </div>
              </div>
              <div className="flex justify-between items-center mt-3">
                <span className="px-2 py-1 bg-green-500/10 text-green-400 rounded-lg text-xs">Connected</span>
                {access.role === 'admin' && (
                  <div className="flex gap-2">
                    <Link
                      href={`/servers/${access.guild_id}`}
                      className="text-xs px-3 py-1.5 rounded-lg bg-amber-500/10 text-amber-500 hover:bg-amber-500/20 transition-colors cursor-pointer"
                    >
                      View Server
                    </Link>
                    <button
                      onClick={() => handleRemoveBot(access.guild_id)}
                      disabled={removingId === access.guild_id}
                      className="text-xs px-3 py-1.5 rounded-lg bg-red-500/10 text-red-500 hover:bg-red-500/20 disabled:opacity-50 transition-colors cursor-pointer"
                    >
                      {removingId === access.guild_id ? 'Removing...' : 'Remove Bot'}
                    </button>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="glass-card p-16 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-zinc-800 text-zinc-400">
            <Icon name="server" className="h-8 w-8" />
          </div>
          <h2 className="text-xl font-semibold text-zinc-300">No Servers</h2>
          <p className="text-zinc-500 mt-2">Ask an admin to grant you server access</p>
        </div>
      )}
    </div>
  );
}
