'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { fetchCached, getCached, setCached } from '@/lib/cache';
import { useAuth } from '@/context/AuthContext';
import type { GuildAccess } from '@/lib/types';
import { Icon } from '@/components/icons';
import { FallbackImage } from '@/components/FallbackImage';
import Link from 'next/link';
import { useGuilds } from '@/context/GuildContext';

const DISCORD_BOT_PERMISSIONS = '8';
const SERVERS_PER_PAGE = 10;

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
  const [guilds, setGuilds] = useState<GuildAccess[]>(() => getCached<GuildAccess[]>('/guilds/my') ?? []);
  const [isLoading, setIsLoading] = useState(() => !getCached<GuildAccess[]>('/guilds/my'));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<number | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const { removeGuild: removeGuildFromContext } = useGuilds();
  const inviteUrl = user?.is_admin ? getDiscordInviteUrl() : null;

  const totalPages = Math.max(1, Math.ceil(guilds.length / SERVERS_PER_PAGE));
  const safePage = Math.min(currentPage, totalPages);
  const startIndex = (safePage - 1) * SERVERS_PER_PAGE;
  const pagedGuilds = guilds.slice(startIndex, startIndex + SERVERS_PER_PAGE);

  useEffect(() => {
    let cancelled = false;
    const cached = getCached<GuildAccess[]>('/guilds/my');
    void fetchCached<GuildAccess[]>('/guilds/my').then((data) => {
      if (!cancelled) setGuilds(Array.isArray(data) ? data : []);
    }).catch((error: unknown) => {
      if (!cancelled && !cached) setLoadError(error instanceof Error ? error.message : 'Failed to load servers.');
    }).finally(() => {
      if (!cancelled) setIsLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  const retryLoad = async () => {
    if (!getCached<GuildAccess[]>('/guilds/my')) setIsLoading(true);
    setLoadError(null);
    try {
      const data = await fetchCached<GuildAccess[]>('/guilds/my', { force: true });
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
      setGuilds((prev) => {
        const next = prev.filter((g) => g.guild_id !== guildId);
        setCached('/guilds/my', next);
        return next;
      });
      removeGuildFromContext(guildId);
    } catch (e: unknown) {
      alert(`Failed to remove bot: ${e instanceof Error ? e.message : 'Unknown error'}`);
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <div className="flex flex-1 flex-col gap-6 animate-slide-up">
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
        <div className="flex flex-1 flex-col gap-4">
          <div className="overflow-hidden rounded-2xl border border-white/10 bg-zinc-900/50 backdrop-blur-md divide-y divide-white/5">
            {pagedGuilds.map((access) => (
              <div
                key={access.id}
                className="flex flex-col gap-3 px-5 py-3.5 transition-colors hover:bg-white/[0.03] sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 items-center gap-3.5">
                  <div className="relative flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-zinc-800">
                    {access.guild?.icon_url ? (
                      <FallbackImage
                        src={access.guild.icon_url}
                        alt={access.guild?.name || 'Server'}
                        className="object-cover"
                        sizes="40px"
                      />
                    ) : (
                      <Icon name="server" className="h-5 w-5 text-amber-400" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <h3 className="truncate font-medium text-zinc-100">
                      {access.guild?.name || 'Unknown Server'}
                    </h3>
                    <p className="text-xs text-zinc-500">Role: {access.role}</p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5 sm:justify-end">
                  <span className="rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-400">
                    Connected
                  </span>
                  {access.role === 'admin' && (
                    <>
                      <Link
                        href={`/servers/${access.guild_id}`}
                        className="rounded-lg bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-400 transition-colors hover:bg-amber-500/20"
                      >
                        View Server
                      </Link>
                      <button
                        onClick={() => handleRemoveBot(access.guild_id)}
                        disabled={removingId === access.guild_id}
                        className="rounded-lg bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-400 transition-colors hover:bg-red-500/20 disabled:opacity-50"
                      >
                        {removingId === access.guild_id ? 'Removing...' : 'Remove Bot'}
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="mt-auto pt-4 flex flex-col items-center justify-between gap-3 px-1 text-xs text-zinc-400 sm:flex-row">
            <p>
              Showing <span className="font-medium text-zinc-200">{startIndex + 1}</span>–
              <span className="font-medium text-zinc-200">{Math.min(startIndex + SERVERS_PER_PAGE, guilds.length)}</span> of{' '}
              <span className="font-medium text-zinc-200">{guilds.length}</span> server{guilds.length === 1 ? '' : 's'}
            </p>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={safePage <= 1}
                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-zinc-900/70 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Icon name="arrow-left" className="h-3.5 w-3.5" />
                Previous
              </button>
              {Array.from({ length: totalPages }, (_, idx) => idx + 1)
                .filter((page) => page === 1 || page === totalPages || Math.abs(page - safePage) <= 1)
                .reduce<Array<number | 'ellipsis'>>((acc, page, idx, arr) => {
                  if (idx > 0 && page - arr[idx - 1] > 1) acc.push('ellipsis');
                  acc.push(page);
                  return acc;
                }, [])
                .map((item, idx) =>
                  item === 'ellipsis' ? (
                    <span key={`ellipsis-${idx}`} className="px-1.5 text-zinc-500">
                      ...
                    </span>
                  ) : (
                    <button
                      key={item}
                      type="button"
                      onClick={() => setCurrentPage(item)}
                      className={`min-w-[28px] rounded-lg px-2 py-1.5 text-xs font-medium transition ${
                        item === safePage
                          ? 'bg-amber-500 text-zinc-950 font-semibold'
                          : 'border border-white/10 bg-zinc-900/70 text-zinc-300 hover:bg-white/10'
                      }`}
                    >
                      {item}
                    </button>
                  )
                )}
              <button
                type="button"
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                disabled={safePage >= totalPages}
                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-zinc-900/70 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Next
                <Icon name="arrow-right" className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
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
