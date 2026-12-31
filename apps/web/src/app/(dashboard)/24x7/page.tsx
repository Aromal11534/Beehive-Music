'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { api, ApiError } from '@/lib/api';
import { fetchCached, getCached } from '@/lib/cache';
import type { PlaylistDetail, PlaylistSummary, PlaylistTrack } from '@/lib/types';
import { Icon } from '@/components/icons';
import { FallbackImage } from '@/components/FallbackImage';
import { useGuilds } from '@/context/GuildContext';
import { usePlayer } from '@/context/PlayerContext';

const MAX_24X7_TRACKS = 500;
const STORAGE_KEY_PREFIX = 'beehive:24x7:playlists:';

type PlaylistFilter = 'all' | 'personal' | 'server';

interface LibraryPlaylist extends PlaylistSummary {
  scope: 'personal' | 'server';
}

interface QueuedTrack extends PlaylistTrack {
  playlistName: string;
  queueKey: string;
}

function getErrorMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return fallback;
}

function formatDuration(ms?: number | null) {
  if (!ms || ms <= 0) return '--:--';
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function formatTotalDuration(ms: number) {
  if (!ms || ms <= 0) return null;
  const totalMinutes = Math.floor(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** Deterministic seeded Fisher-Yates shuffle so preview order matches playback. */
function seededShuffle<T>(items: T[], seed: number): T[] {
  const result = [...items];
  let s = seed | 0;
  const nextRand = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function readStoredIds(guildId: string | null): number[] {
  if (typeof window === 'undefined' || !guildId) return [];
  try {
    const raw = localStorage.getItem(`${STORAGE_KEY_PREFIX}${guildId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0);
  } catch {
    return [];
  }
}

function writeStoredIds(guildId: string | null, ids: number[]) {
  if (typeof window === 'undefined' || !guildId) return;
  try {
    localStorage.setItem(`${STORAGE_KEY_PREFIX}${guildId}`, JSON.stringify(ids));
  } catch {
    // Non-fatal storage error
  }
}

function PlaylistArtwork({ artworks, size = 'sm' }: { artworks?: string[]; size?: 'sm' | 'md' }) {
  const valid = (artworks ?? []).filter(Boolean);
  const dim = size === 'sm' ? 'h-12 w-12' : 'h-14 w-14';
  const imgSize = size === 'sm' ? '48px' : '56px';
  const quadSize = size === 'sm' ? '24px' : '28px';

  return (
    <div className={`relative ${dim} shrink-0 overflow-hidden rounded-md bg-black/40 flex items-center justify-center`}>
      {valid.length > 0 ? (
        valid.length === 1 ? (
          <div className="relative w-full h-full">
            <FallbackImage src={valid[0]} alt="Playlist cover" className="object-cover" sizes={imgSize} />
          </div>
        ) : (
          <div className="grid grid-cols-2 grid-rows-2 w-full h-full">
            {Array.from({ length: 4 }).map((_, i) => {
              const artwork = valid[i] || valid[i % valid.length];
              return artwork ? (
                <div key={i} className="relative w-full h-full">
                  <FallbackImage src={artwork} alt="Playlist cover" className="object-cover" sizes={quadSize} />
                </div>
              ) : (
                <div key={i} className="bg-zinc-800 w-full h-full" />
              );
            })}
          </div>
        )
      ) : (
        <Icon name="disc" className="h-5 w-5 text-emerald-500/50" />
      )}
    </div>
  );
}

export default function Radio24x7Page() {
  const { guilds, selectedGuild } = useGuilds();
  const { state, sendCommand } = usePlayer();

  const activeGuildRecord = guilds.find((g) => g.guild?.discord_guild_id === selectedGuild);
  const activeGuildDbId = activeGuildRecord?.guild_id ?? null;
  const serverPlaylistsPath = activeGuildDbId ? `/guilds/${activeGuildDbId}/playlists` : null;

  const [personalPlaylists, setPersonalPlaylists] = useState<PlaylistSummary[]>(
    () => getCached<PlaylistSummary[]>('/playlists') ?? []
  );
  const [serverPlaylists, setServerPlaylists] = useState<PlaylistSummary[]>(() =>
    serverPlaylistsPath ? (getCached<PlaylistSummary[]>(serverPlaylistsPath) ?? []) : []
  );
  const [loading, setLoading] = useState(() => !getCached<PlaylistSummary[]>('/playlists'));
  const [loadError, setLoadError] = useState<string | null>(null);

  const [filter, setFilter] = useState<PlaylistFilter>('all');
  const [shuffleTracks, setShuffleTracks] = useState(true);
  const [shuffleSeed, setShuffleSeed] = useState(1);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);

  const [stagedByGuild, setStagedByGuild] = useState<Record<string, number[]>>({});
  const [detailsById, setDetailsById] = useState<Record<number, PlaylistDetail>>({});
  const [loadingDetails, setLoadingDetails] = useState(false);

  const [draggingId, setDraggingId] = useState<number | null>(null);
  const [isDropActive, setIsDropActive] = useState(false);

  const guildKey = selectedGuild || '__default__';
  const stagedIds = useMemo(
    () => stagedByGuild[guildKey] ?? readStoredIds(selectedGuild),
    [stagedByGuild, guildKey, selectedGuild]
  );

  const updateStagedIds = useCallback(
    (updater: (prev: number[]) => number[]) => {
      setStagedByGuild((prev) => {
        const current = prev[guildKey] ?? readStoredIds(selectedGuild);
        const next = updater(current);
        writeStoredIds(selectedGuild, next);
        return { ...prev, [guildKey]: next };
      });
    },
    [guildKey, selectedGuild]
  );

  // Load personal & server playlists
  useEffect(() => {
    let active = true;
    const personalPromise = fetchCached<PlaylistSummary[]>('/playlists').catch((err: unknown) => {
      if (active) setLoadError(getErrorMessage(err, 'Failed to load personal playlists.'));
      return getCached<PlaylistSummary[]>('/playlists') ?? [];
    });
    const serverPromise = serverPlaylistsPath
      ? fetchCached<PlaylistSummary[]>(serverPlaylistsPath).catch((err: unknown) => {
          if (active) setLoadError((prev) => prev ?? getErrorMessage(err, 'Failed to load server playlists.'));
          return getCached<PlaylistSummary[]>(serverPlaylistsPath) ?? [];
        })
      : Promise.resolve<PlaylistSummary[]>([]);

    void Promise.all([personalPromise, serverPromise]).then(([personal, server]) => {
      if (!active) return;
      setPersonalPlaylists(personal);
      setServerPlaylists(server);
      setLoading(false);
    });

    return () => {
      active = false;
    };
  }, [serverPlaylistsPath]);

  const allPlaylists = useMemo<LibraryPlaylist[]>(() => {
    const merged: LibraryPlaylist[] = [];
    const seen = new Set<number>();
    for (const p of personalPlaylists) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      merged.push({ ...p, scope: 'personal' });
    }
    for (const p of serverPlaylists) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      merged.push({ ...p, scope: 'server' });
    }
    return merged;
  }, [personalPlaylists, serverPlaylists]);

  const counts = useMemo(
    () => ({
      all: allPlaylists.length,
      personal: personalPlaylists.length,
      server: serverPlaylists.length,
    }),
    [allPlaylists.length, personalPlaylists.length, serverPlaylists.length]
  );

  const playlistsById = useMemo(() => {
    const map = new Map<number, LibraryPlaylist>();
    for (const p of allPlaylists) map.set(p.id, p);
    return map;
  }, [allPlaylists]);

  const stagedSet = useMemo(() => new Set(stagedIds), [stagedIds]);

  const stagedPlaylists = useMemo(
    () => stagedIds.map((id) => playlistsById.get(id)).filter((p): p is LibraryPlaylist => Boolean(p)),
    [stagedIds, playlistsById]
  );

  // Fetch track lists for staged playlists to populate the equivalent songs queue
  useEffect(() => {
    if (stagedPlaylists.length === 0) return;
    const missingIds = stagedPlaylists
      .map((p) => p.id)
      .filter((id) => !detailsById[id]);
    if (missingIds.length === 0) return;

    let active = true;
    const cachedEntries: Record<number, PlaylistDetail> = {};
    const toFetch: number[] = [];

    for (const id of missingIds) {
      const cached = getCached<PlaylistDetail>(`/playlists/${id}`);
      if (cached) {
        cachedEntries[id] = cached;
      } else {
        toFetch.push(id);
      }
    }

    if (Object.keys(cachedEntries).length > 0 && toFetch.length === 0) {
      queueMicrotask(() => {
        if (active) setDetailsById((prev) => ({ ...prev, ...cachedEntries }));
      });
      return () => {
        active = false;
      };
    }

    queueMicrotask(() => {
      if (active) {
        if (Object.keys(cachedEntries).length > 0) {
          setDetailsById((prev) => ({ ...prev, ...cachedEntries }));
        }
        setLoadingDetails(true);
      }
    });

    void Promise.all(
      toFetch.map((id) =>
        fetchCached<PlaylistDetail>(`/playlists/${id}`)
          .then((detail) => [id, detail] as const)
          .catch(() => null)
      )
    ).then((results) => {
      if (!active) return;
      const fetched: Record<number, PlaylistDetail> = {};
      for (const entry of results) {
        if (entry) fetched[entry[0]] = entry[1];
      }
      if (Object.keys(fetched).length > 0) {
        setDetailsById((prev) => ({ ...prev, ...fetched }));
      }
      setLoadingDetails(false);
    });

    return () => {
      active = false;
    };
  }, [stagedPlaylists, detailsById]);

  const filteredPlaylists = useMemo(() => {
    if (filter === 'all') return allPlaylists;
    return allPlaylists.filter((p) => p.scope === filter);
  }, [allPlaylists, filter]);

  // Build equivalent 24x7 songs queue matching exact playback order & filters
  const queuePreview = useMemo(() => {
    const raw: QueuedTrack[] = [];
    for (const p of stagedPlaylists) {
      const detail = detailsById[p.id];
      if (!detail?.tracks?.length) continue;
      for (let i = 0; i < detail.tracks.length; i++) {
        const t = detail.tracks[i];
        raw.push({
          ...t,
          playlistName: p.name,
          queueKey: `${p.id}-${t.id ?? i}-${i}`,
        });
      }
    }

    let duplicatesSkipped = 0;
    const seen = new Set<string>();
    const unique: QueuedTrack[] = [];
    for (const t of raw) {
      const key = (t.track_identifier || t.track_url || t.track_title).trim().toLowerCase();
      if (!key || seen.has(key)) {
        duplicatesSkipped++;
        continue;
      }
      seen.add(key);
      unique.push(t);
    }

    const ordered = shuffleTracks ? seededShuffle(unique, shuffleSeed) : unique;
    const trimmedCount = Math.max(0, ordered.length - MAX_24X7_TRACKS);
    const tracks = ordered.slice(0, MAX_24X7_TRACKS);
    const totalDurationMs = tracks.reduce((sum, t) => sum + (t.duration_ms || 0), 0);

    return {
      tracks,
      rawCount: raw.length,
      duplicatesSkipped,
      trimmedCount,
      totalDurationMs,
    };
  }, [stagedPlaylists, detailsById, shuffleTracks, shuffleSeed]);

  const addPlaylistToStage = useCallback(
    (playlistId: number) => {
      const playlist = playlistsById.get(playlistId);
      if (!playlist) return;
      if (stagedSet.has(playlistId)) {
        toast.info(`"${playlist.name}" is already in the 24x7 queue.`);
        return;
      }
      updateStagedIds((prev) => (prev.includes(playlistId) ? prev : [...prev, playlistId]));
    },
    [playlistsById, stagedSet, updateStagedIds]
  );

  const removeFromStage = useCallback(
    (playlistId: number) => {
      updateStagedIds((prev) => prev.filter((id) => id !== playlistId));
    },
    [updateStagedIds]
  );

  const moveStaged = useCallback(
    (index: number, delta: -1 | 1) => {
      updateStagedIds((prev) => {
        const target = index + delta;
        if (target < 0 || target >= prev.length) return prev;
        const next = [...prev];
        [next[index], next[target]] = [next[target], next[index]];
        return next;
      });
    },
    [updateStagedIds]
  );

  const handleDragStart = (e: React.DragEvent<HTMLDivElement>, playlistId: number) => {
    setDraggingId(playlistId);
    e.dataTransfer.setData('text/plain', String(playlistId));
    e.dataTransfer.effectAllowed = 'copy';
  };

  const handleDragEnd = () => {
    setDraggingId(null);
    setIsDropActive(false);
  };

  const handleDragOver = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!isDropActive) setIsDropActive(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDropActive(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault();
    setIsDropActive(false);
    const raw = e.dataTransfer.getData('text/plain');
    const id = Number.parseInt(raw, 10);
    setDraggingId(null);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    addPlaylistToStage(id);
  };

  const handleStart = async () => {
    if (!selectedGuild) {
      toast.error('Please select a Discord server first.');
      return;
    }
    if (stagedPlaylists.length === 0) {
      toast.error('Drag at least one playlist to the 24x7 queue.');
      return;
    }

    setStarting(true);
    try {
      let tracksToSend = queuePreview.tracks;
      let wasTrimmed = queuePreview.trimmedCount > 0;

      // Fallback fetch if user clicks Start before preview finishes loading
      const missingDetails = stagedPlaylists.some((p) => !detailsById[p.id]);
      if (missingDetails) {
        const details = await Promise.all(
          stagedPlaylists.map((p) =>
            detailsById[p.id] ? Promise.resolve(detailsById[p.id]) : fetchCached<PlaylistDetail>(`/playlists/${p.id}`)
          )
        );
        const nextMap: Record<number, PlaylistDetail> = { ...detailsById };
        let combined: QueuedTrack[] = [];
        for (let i = 0; i < stagedPlaylists.length; i++) {
          const p = stagedPlaylists[i];
          const detail = details[i];
          nextMap[p.id] = detail;
          for (let j = 0; j < (detail.tracks?.length ?? 0); j++) {
            const t = detail.tracks[j];
            combined.push({ ...t, playlistName: p.name, queueKey: `${p.id}-${t.id ?? j}-${j}` });
          }
        }
        setDetailsById(nextMap);

        const seen = new Set<string>();
        combined = combined.filter((t) => {
          const key = (t.track_identifier || t.track_url || t.track_title).trim().toLowerCase();
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        if (shuffleTracks) combined = seededShuffle(combined, shuffleSeed);
        wasTrimmed = combined.length > MAX_24X7_TRACKS;
        tracksToSend = combined.slice(0, MAX_24X7_TRACKS);
      }

      if (tracksToSend.length === 0) {
        toast.error('The selected playlists have no playable tracks.');
        return;
      }

      const finalTracks = tracksToSend.map((t) => ({
        title: t.track_title,
        author: t.track_author || 'Unknown Artist',
        url: t.track_url,
        identifier: t.track_identifier || undefined,
        duration: t.duration_ms || 0,
        artwork_url: t.artwork_url || undefined,
        source: t.source || (t.track_url.includes('spotify') ? 'spotify' : 'youtube'),
      }));

      await api.post('/player/play', {
        guild_id: selectedGuild,
        tracks: finalTracks,
        action: 'play',
        loop_mode: 'queue',
      });

      if (wasTrimmed) {
        toast.success(`Started ${finalTracks.length} tracks (capped at ${MAX_24X7_TRACKS}) on 24x7 mode.`);
      } else {
        toast.success(`Started ${finalTracks.length} tracks in 24x7 loop mode.`);
      }
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, 'Could not start 24x7 playback.'));
    } finally {
      setStarting(false);
    }
  };

  const is24x7Live = Boolean(state?.loop_mode === 'queue' && (state?.is_playing || state?.current_track));

  const handleStop24x7 = async () => {
    setStopping(true);
    try {
      const stopped = await sendCommand('stop');
      const loopCleared = await sendCommand('loop', 'off');
      if (stopped || loopCleared) {
        toast.success('24x7 playback stopped.');
      } else {
        toast.error('Could not stop 24x7 playback.');
      }
    } finally {
      setStopping(false);
    }
  };

  const handleToggleLoop = async () => {
    const next = state?.loop_mode === 'queue' ? 'off' : 'queue';
    if (await sendCommand('loop', next)) {
      toast.success(next === 'queue' ? '24x7 Queue Loop enabled.' : '24x7 Queue Loop turned off.');
    } else {
      toast.error('Could not change loop mode.');
    }
  };

  const tabs: Array<{ key: PlaylistFilter; label: string; count: number }> = [
    { key: 'all', label: 'All', count: counts.all },
    { key: 'personal', label: 'Personal', count: counts.personal },
    { key: 'server', label: 'Server', count: counts.server },
  ];

  const durationSummary = formatTotalDuration(queuePreview.totalDurationMs);

  return (
    <div className="lg:absolute lg:top-2 lg:bottom-[90px] lg:left-2 lg:right-2 flex flex-col min-h-0 animate-fade-in">
      {loadError && allPlaylists.length === 0 && (
        <div className="mb-2 shrink-0 rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-2.5 text-sm text-red-200">
          {loadError}
        </div>
      )}

      {/* Narrow left Playlists card + wider right 24x7 card (Playlists Drop Zone | Equivalent Songs Queue) */}
      <div className="grid grid-cols-1 lg:grid-cols-[300px_minmax(0,1fr)] xl:grid-cols-[320px_minmax(0,1fr)] gap-2 flex-1 min-h-0">
        {/* Left Card: Compact Playlists Picker */}
        <section className="flex flex-col min-h-[380px] lg:min-h-0 overflow-hidden rounded-lg bg-[#121212]">
          <div className="shrink-0 h-12 px-4 border-b border-white/5 flex items-center">
            <div role="tablist" aria-label="Playlist type" className="flex h-full items-center gap-4">
              {tabs.map((tab) => {
                const active = filter === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setFilter(tab.key)}
                    className={`relative flex h-full items-center gap-1.5 text-sm font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      active ? 'text-white' : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    <span>{tab.label}</span>
                    <span className={`text-xs tabular-nums ${active ? 'text-emerald-400' : 'text-zinc-500'}`}>
                      {tab.count}
                    </span>
                    <span
                      className={`absolute -bottom-px left-0 right-0 h-0.5 rounded-full bg-emerald-400 transition-opacity duration-200 ${
                        active ? 'opacity-100' : 'opacity-0'
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2">
            {loading && allPlaylists.length === 0 ? (
              <div className="flex h-full min-h-[180px] items-center justify-center text-sm text-zinc-400">
                <Icon name="loader" className="mr-2 h-4 w-4 animate-spin text-emerald-400" />
                Loading...
              </div>
            ) : filteredPlaylists.length === 0 ? (
              <div className="flex h-full min-h-[200px] flex-col items-center justify-center text-center px-4">
                <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-black/40 text-emerald-500/50">
                  <Icon name="disc" className="h-5 w-5" />
                </div>
                <p className="text-sm font-semibold text-white">No playlists</p>
                <p className="mt-1 text-xs text-zinc-400">
                  Create one in Playlists.
                </p>
              </div>
            ) : (
              filteredPlaylists.map((playlist) => {
                const isAdded = stagedSet.has(playlist.id);
                const isDragging = draggingId === playlist.id;
                return (
                  <div
                    key={playlist.id}
                    draggable
                    onDragStart={(e) => handleDragStart(e, playlist.id)}
                    onDragEnd={handleDragEnd}
                    className={`group flex min-w-0 items-center gap-2.5 rounded-lg p-2 transition cursor-grab active:cursor-grabbing select-none ${
                      isDragging
                        ? 'bg-emerald-500/15 ring-1 ring-emerald-400/50 opacity-80'
                        : isAdded
                          ? 'bg-white/5 hover:bg-white/10'
                          : 'bg-white/10 hover:bg-white/[0.16]'
                    }`}
                  >
                    <div className="text-zinc-500/60 group-hover:text-zinc-300 transition shrink-0">
                      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <circle cx="9" cy="6" r="1.5" />
                        <circle cx="15" cy="6" r="1.5" />
                        <circle cx="9" cy="12" r="1.5" />
                        <circle cx="15" cy="12" r="1.5" />
                        <circle cx="9" cy="18" r="1.5" />
                        <circle cx="15" cy="18" r="1.5" />
                      </svg>
                    </div>

                    <PlaylistArtwork artworks={playlist.top_artworks} size="sm" />

                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-white group-hover:text-emerald-400 transition">
                        {playlist.name}
                      </p>
                      <p className="truncate text-xs text-zinc-400 mt-0.5">
                        {playlist.track_count ?? 0} tracks
                        {filter === 'all' ? (
                          <span className="text-zinc-500"> · {playlist.scope === 'server' ? 'Server' : 'Personal'}</span>
                        ) : null}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => addPlaylistToStage(playlist.id)}
                      disabled={isAdded}
                      title={isAdded ? 'Already added' : `Add "${playlist.name}" to 24x7 queue`}
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition ${
                        isAdded
                          ? 'text-emerald-400/70 cursor-default'
                          : 'text-zinc-400 hover:bg-white/10 hover:text-white cursor-pointer'
                      }`}
                    >
                      <Icon name={isAdded ? 'check-circle' : 'plus'} className="h-4 w-4" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Right Card: Expanded 24x7 Builder (Staged Playlists + Equivalent Songs Queue) */}
        <section
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`flex flex-col min-h-[480px] lg:min-h-0 overflow-hidden rounded-lg bg-[#121212] transition-all duration-150 ${
            isDropActive ? 'ring-2 ring-emerald-400/60 bg-emerald-500/[0.04]' : ''
          }`}
        >
          {/* Card Header */}
          <div className="shrink-0 h-12 flex items-center justify-between gap-3 px-4 border-b border-white/5">
            <div className="flex items-center gap-2 min-w-0">
              <Icon name="radio" className="h-4 w-4 text-emerald-400 shrink-0" />
              <h2 className="text-sm font-semibold text-white whitespace-nowrap">24x7 Music</h2>
              <span className="text-xs font-medium tabular-nums text-zinc-500">
                {stagedPlaylists.length}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void handleToggleLoop()}
                title={is24x7Live ? 'Click to turn off Queue Loop' : 'Click to enable Queue Loop'}
                className="inline-flex items-center gap-1.5 mr-1 text-xs font-medium transition cursor-pointer whitespace-nowrap"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    is24x7Live ? 'bg-emerald-400 animate-pulse' : 'bg-zinc-600'
                  }`}
                />
                <span className={is24x7Live ? 'text-emerald-400' : 'text-zinc-400 hover:text-zinc-200'}>
                  {is24x7Live ? 'Playing 24x7' : 'Loop off'}
                </span>
              </button>

              <button
                type="button"
                aria-pressed={shuffleTracks}
                onClick={() => {
                  setShuffleTracks((prev) => {
                    const next = !prev;
                    if (next) setShuffleSeed((s) => s + 1);
                    return next;
                  });
                }}
                title={shuffleTracks ? 'Shuffle On (click to turn off)' : 'Shuffle Off (click to shuffle)'}
                aria-label={shuffleTracks ? 'Disable Shuffle' : 'Enable Shuffle'}
                className={`p-1.5 transition cursor-pointer ${
                  shuffleTracks
                    ? 'text-emerald-500 hover:text-emerald-400'
                    : 'text-zinc-500 hover:text-zinc-300'
                }`}
              >
                <Icon name="shuffle" className="h-4 w-4" />
              </button>

              {stagedPlaylists.length > 0 && (
                <button
                  type="button"
                  onClick={() => updateStagedIds(() => [])}
                  title="Clear staged playlists"
                  aria-label="Clear staged playlists"
                  className="p-1.5 text-zinc-400 hover:text-red-400 transition cursor-pointer"
                >
                  <Icon name="trash" className="h-4 w-4" />
                </button>
              )}

              {is24x7Live && (
                <button
                  type="button"
                  disabled={stopping || starting}
                  onClick={() => void handleStop24x7()}
                  title="Stop 24x7 playback"
                  aria-label="Stop 24x7 playback"
                  className="ml-1 flex h-8 w-8 items-center justify-center rounded-full bg-red-500/20 text-red-400 transition hover:bg-red-500 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shrink-0"
                >
                  {stopping ? (
                    <Icon name="loader" className="h-4 w-4 animate-spin" />
                  ) : (
                    <svg viewBox="0 0 16 16" className="h-3 w-3 fill-current" aria-hidden="true">
                      <rect x="3" y="3" width="10" height="10" rx="1.5" />
                    </svg>
                  )}
                </button>
              )}

              <button
                type="button"
                disabled={stagedPlaylists.length === 0 || !selectedGuild || starting || stopping}
                onClick={() => void handleStart()}
                title="Start 24x7 playback"
                aria-label="Start 24x7 playback"
                className="ml-1 flex h-8 w-8 items-center justify-center rounded-full bg-emerald-500 text-black shadow-lg transition hover:scale-105 hover:bg-emerald-400 disabled:opacity-40 disabled:hover:scale-100 disabled:cursor-not-allowed cursor-pointer shrink-0"
              >
                {starting ? (
                  <Icon name="loader" className="h-4 w-4 animate-spin" />
                ) : (
                  <Icon name="play" className="h-3.5 w-3.5 fill-black ml-0.5" />
                )}
              </button>
            </div>
          </div>

          {/* Inner Split: Staged Playlists (left) | Equivalent Songs Queue (right) */}
          <div className="grid grid-cols-1 xl:grid-cols-[minmax(280px,360px)_minmax(0,1fr)] flex-1 min-h-0 overflow-y-auto xl:overflow-hidden">
            {/* Inner Left: Staged Playlists + Controls */}
            <div className="flex flex-col min-h-0 xl:border-r xl:border-white/5">
              <div className="flex-1 min-h-0 overflow-y-auto p-3">
                {stagedPlaylists.length === 0 ? (
                  <div
                    className={`flex h-full min-h-[200px] flex-col items-center justify-center rounded-lg border border-dashed p-6 text-center transition ${
                      isDropActive
                        ? 'border-emerald-400/70 bg-emerald-500/10'
                        : 'border-white/10 bg-white/[0.02]'
                    }`}
                  >
                    <div
                      className={`mb-3 flex h-11 w-11 items-center justify-center rounded-full transition ${
                        isDropActive ? 'bg-emerald-500/20 text-emerald-300' : 'bg-black/40 text-emerald-500/60'
                      }`}
                    >
                      <Icon name="radio" className="h-5 w-5" />
                    </div>
                    <p className="text-sm font-semibold text-white">
                      {isDropActive ? 'Release to add' : 'Drop playlists here'}
                    </p>
                    <p className="mt-1 max-w-[220px] text-xs text-zinc-400">
                      Drag playlists from the left to build your 24x7 queue.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {stagedPlaylists.map((playlist, index) => (
                      <div
                        key={playlist.id}
                        className="flex min-w-0 items-center gap-2.5 rounded-lg bg-white/10 p-2"
                      >
                        <span className="w-4 text-center text-xs font-medium tabular-nums text-zinc-400 shrink-0">
                          {index + 1}
                        </span>

                        <PlaylistArtwork artworks={playlist.top_artworks} size="sm" />

                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-semibold text-white">{playlist.name}</p>
                          <p className="truncate text-xs text-zinc-400 mt-0.5">
                            {playlist.track_count ?? 0} tracks
                            <span className="text-zinc-500"> · {playlist.scope === 'server' ? 'Server' : 'Personal'}</span>
                          </p>
                        </div>

                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            disabled={index === 0}
                            onClick={() => moveStaged(index, -1)}
                            title="Move up"
                            className="flex h-6 w-6 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-25 cursor-pointer disabled:cursor-default transition"
                          >
                            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M4 10l4-4 4 4" />
                            </svg>
                          </button>
                          <button
                            type="button"
                            disabled={index === stagedPlaylists.length - 1}
                            onClick={() => moveStaged(index, 1)}
                            title="Move down"
                            className="flex h-6 w-6 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white disabled:opacity-25 cursor-pointer disabled:cursor-default transition"
                          >
                            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M4 6l4 4 4-4" />
                            </svg>
                          </button>
                          <button
                            type="button"
                            onClick={() => removeFromStage(playlist.id)}
                            title="Remove from 24x7 queue"
                            className="flex h-6 w-6 items-center justify-center rounded-full text-zinc-400 hover:bg-red-500/15 hover:text-red-400 cursor-pointer transition"
                          >
                            <Icon name="x" className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}

                    {isDropActive && (
                      <div className="rounded-lg border border-dashed border-emerald-400/70 bg-emerald-500/10 py-2.5 text-center text-xs font-medium text-emerald-300">
                        Drop to add playlist
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Inner Right: Equivalent 24x7 Songs Queue */}
            <div className="flex flex-col min-h-[280px] xl:min-h-0 min-w-0 border-t border-white/5 xl:border-t-0 bg-black/15">
              <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-3 border-b border-white/5">
                <div className="flex items-center gap-2 min-w-0">
                  <Icon name="queue" className="h-4 w-4 text-zinc-400 shrink-0" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                    Songs Queue
                  </h3>
                  {queuePreview.tracks.length > 0 && (
                    <span className="text-xs tabular-nums text-zinc-500">
                      {queuePreview.tracks.length}
                      {durationSummary ? ` · ${durationSummary}` : ''}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2.5 shrink-0 text-[11px] tabular-nums">
                  {queuePreview.trimmedCount > 0 && (
                    <span className="text-amber-400/90">
                      {MAX_24X7_TRACKS} max · {queuePreview.trimmedCount} trimmed
                    </span>
                  )}
                  {queuePreview.duplicatesSkipped > 0 && (
                    <span className="text-zinc-500">
                      {queuePreview.duplicatesSkipped} dup{queuePreview.duplicatesSkipped === 1 ? '' : 's'} skipped
                    </span>
                  )}
                </div>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto px-2 py-2">
                {stagedPlaylists.length === 0 ? (
                  is24x7Live && state?.current_track ? (
                    <div className="space-y-0.5">
                      <div className="flex min-w-0 items-center gap-3 rounded-lg bg-white/[0.06] px-2.5 py-2">
                        <span className="w-7 text-right text-[10px] font-medium uppercase text-emerald-400 shrink-0">
                          Live
                        </span>
                        <div className="relative h-9 w-9 shrink-0 overflow-hidden rounded bg-zinc-800">
                          <FallbackImage
                            src={state.current_track.artwork_url}
                            alt={state.current_track.track_title || state.current_track.title || 'Track'}
                            className="object-cover"
                            sizes="36px"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-emerald-400">
                            {state.current_track.track_title || state.current_track.title || 'Unknown Track'}
                          </p>
                          <p className="truncate text-xs text-zinc-400">
                            {state.current_track.track_author || state.current_track.author || 'Unknown Artist'}
                          </p>
                        </div>
                        <span className="shrink-0 text-xs tabular-nums text-zinc-500 pl-2">
                          {formatDuration(state.current_track.duration_ms ?? state.current_track.duration)}
                        </span>
                      </div>
                      {(state.queue ?? []).map((track, idx) => (
                        <div
                          key={track.queue_id || `${track.track_url || track.url}-${idx}`}
                          className="group flex min-w-0 items-center gap-3 rounded-lg px-2.5 py-2 hover:bg-white/[0.06] transition"
                        >
                          <span className="w-7 text-right text-xs tabular-nums text-zinc-500 shrink-0">
                            {idx + 1}
                          </span>
                          <div className="relative h-9 w-9 shrink-0 overflow-hidden rounded bg-zinc-800">
                            <FallbackImage
                              src={track.artwork_url || track.artworkUrl}
                              alt={track.track_title || track.title || 'Track'}
                              className="object-cover"
                              sizes="36px"
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-zinc-100">
                              {track.track_title || track.title || 'Unknown Track'}
                            </p>
                            <p className="truncate text-xs text-zinc-400">
                              {track.track_author || track.author || 'Unknown Artist'}
                            </p>
                          </div>
                          <span className="shrink-0 text-xs tabular-nums text-zinc-500 pl-2">
                            {formatDuration(track.duration_ms ?? track.duration)}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="flex h-full min-h-[200px] flex-col items-center justify-center text-center px-6">
                      <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-black/40 text-zinc-500">
                        <Icon name="queue" className="h-5 w-5" />
                      </div>
                      <p className="text-sm font-medium text-zinc-300">No songs queued</p>
                      <p className="mt-1 max-w-xs text-xs text-zinc-500">
                        The combined song order from your staged playlists will appear here.
                      </p>
                    </div>
                  )
                ) : loadingDetails && queuePreview.tracks.length === 0 ? (
                  <div className="flex h-full min-h-[200px] items-center justify-center text-sm text-zinc-400">
                    <Icon name="loader" className="mr-2 h-4 w-4 animate-spin text-emerald-400" />
                    Loading tracks...
                  </div>
                ) : queuePreview.tracks.length === 0 ? (
                  <div className="flex h-full min-h-[200px] flex-col items-center justify-center text-center px-6">
                    <p className="text-sm font-medium text-zinc-300">No tracks found</p>
                    <p className="mt-1 text-xs text-zinc-500">Selected playlists are empty.</p>
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {queuePreview.tracks.map((track, idx) => (
                      <div
                        key={track.queueKey}
                        className="group flex min-w-0 items-center gap-3 rounded-lg px-2.5 py-2 hover:bg-white/[0.06] transition"
                      >
                        <span className="w-7 text-right text-xs tabular-nums text-zinc-500 shrink-0">
                          {idx + 1}
                        </span>
                        <div className="relative h-9 w-9 shrink-0 overflow-hidden rounded bg-zinc-800">
                          <FallbackImage
                            src={track.artwork_url}
                            alt={track.track_title}
                            className="object-cover"
                            sizes="36px"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-zinc-100 group-hover:text-emerald-400 transition">
                            {track.track_title}
                          </p>
                          <p className="truncate text-xs text-zinc-400">
                            {track.track_author || 'Unknown Artist'}
                            <span className="text-zinc-600"> · {track.playlistName}</span>
                          </p>
                        </div>
                        <span className="shrink-0 text-xs tabular-nums text-zinc-500 pl-2">
                          {formatDuration(track.duration_ms)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
