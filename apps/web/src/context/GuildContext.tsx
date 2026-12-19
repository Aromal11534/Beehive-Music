'use client';

import { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { api } from '@/lib/api';
import type { GuildAccess } from '@/lib/types';
import { useAuth } from '@/context/AuthContext';

interface GuildContextType {
  guilds: GuildAccess[];
  selectedGuild: string;
  setSelectedGuild: (id: string) => void;
  removeGuild: (guildId: number) => void;
  isLoading: boolean;
}

const GuildContext = createContext<GuildContextType | undefined>(undefined);

export function GuildProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated, isLoading: authLoading, user } = useAuth();
  const [guilds, setGuilds] = useState<GuildAccess[]>([]);
  const [selectedGuild, setSelectedGuildState] = useState<string>('');
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (authLoading) return;
    let cancelled = false;

    async function loadGuilds() {
      await Promise.resolve();
      if (cancelled) return;

      if (!isAuthenticated) {
        setGuilds([]);
        setSelectedGuildState('');
        setIsLoading(false);
        return;
      }

      setIsLoading(true);
      try {
        const [data, active] = await Promise.all([
          api.get<GuildAccess[]>('/guilds/my'),
          api.get<{ discord_guild_id: string | null }>('/guilds/active').catch(() => ({ discord_guild_id: null })),
        ]);
        if (cancelled) return;

        const g = Array.isArray(data) ? data : [];
        setGuilds(g);

        const activeGuild = active?.discord_guild_id;
        const savedGuild = localStorage.getItem('beehive_selected_guild');
        if (activeGuild && g.some(guild => guild.guild?.discord_guild_id === activeGuild)) {
          setSelectedGuildState(activeGuild);
          localStorage.setItem('beehive_selected_guild', activeGuild);
        } else if (savedGuild && g.some(guild => guild.guild?.discord_guild_id === savedGuild)) {
          setSelectedGuildState(savedGuild);
        } else if (g.length > 0) {
          setSelectedGuildState(g[0].guild?.discord_guild_id || '');
        }
      } catch (err) {
        if (!cancelled) {
          console.error("Failed to load guilds:", err);
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    void loadGuilds();
    return () => {
      cancelled = true;
    };
  }, [authLoading, isAuthenticated, user?.id]);

  const setSelectedGuild = (id: string) => {
    setSelectedGuildState(id);
    localStorage.setItem('beehive_selected_guild', id);
  };

  const removeGuild = (guildId: number) => {
    const remaining = guilds.filter((access) => access.guild_id !== guildId);
    setGuilds(remaining);
    if (!remaining.some((access) => access.guild?.discord_guild_id === selectedGuild)) {
      const nextGuild = remaining[0]?.guild?.discord_guild_id || '';
      setSelectedGuildState(nextGuild);
      if (nextGuild) localStorage.setItem('beehive_selected_guild', nextGuild);
      else localStorage.removeItem('beehive_selected_guild');
    }
  };

  return (
    <GuildContext.Provider value={{ guilds, selectedGuild, setSelectedGuild, removeGuild, isLoading }}>
      {children}
    </GuildContext.Provider>
  );
}

export function useGuilds() {
  const context = useContext(GuildContext);
  if (context === undefined) {
    throw new Error('useGuilds must be used within a GuildProvider');
  }
  return context;
}
