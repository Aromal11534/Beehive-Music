'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import { usePlayer, usePlaybackPosition } from '@/context/PlayerContext';
import { FallbackImage } from '@/components/FallbackImage';
import { Icon } from '@/components/icons';
import { useGuilds } from '@/context/GuildContext';
import type { PlayerTrack, PlaylistSummary } from '@/lib/types';
import { api, ApiError } from '@/lib/api';

function getTrackTitle(track: PlayerTrack | null | undefined) {
  return track?.title || track?.track_title || 'Unknown Track';
}

function getTrackAuthor(track: PlayerTrack | null | undefined) {
  return track?.author || track?.track_author || 'Unknown Artist';
}

function isDuplicateError(error: unknown) {
  return error instanceof ApiError && (error.status === 409 || error.status === 400);
}

function formatTime(ms: number) {
  const s = Math.floor(Math.max(0, ms) / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${(s % 60).toString().padStart(2, '0')}`;
}

function PlaybackScrubber({
  duration,
  trackKey,
  controlsDisabled,
  isBuffering,
  bufferProgress,
  connectionError,
}: {
  duration: number;
  trackKey: string;
  controlsDisabled: boolean;
  isBuffering: boolean;
  bufferProgress: number;
  connectionError: string | null;
}) {
  const { isDraggingRef, commitSeek } = usePlayer();
  const livePosition = usePlaybackPosition();
  const [localSeek, setLocalSeek] = useState<{ trackKey: string; value: number } | null>(null);
  const latestDragValueRef = useRef<number | null>(null);

  const isDraggingThisTrack = localSeek?.trackKey === trackKey;
  const displayPosition = isDraggingThisTrack ? localSeek.value : livePosition;
  const progress = duration > 0 ? Math.min(Math.max((displayPosition / duration) * 100, 0), 100) : 0;
  const clampedBuffer = Math.min(Math.max(isBuffering ? Math.max(bufferProgress, 12) : bufferProgress, 0), 100);

  const finishSeek = useCallback(async (value: number) => {
    const target = Math.max(0, Math.min(value, duration));
    latestDragValueRef.current = null;
    setLocalSeek(null);
    if (!(await commitSeek(target))) {
      toast.error(connectionError || 'Live player controls are disconnected.', { id: 'player-connection-error' });
    }
  }, [commitSeek, connectionError, duration]);

  return (
    <div className="flex items-center gap-3 text-xs text-zinc-400 font-medium">
      <span className="w-10 text-right tabular-nums">{formatTime(displayPosition)}</span>
      <div className="group relative h-1.5 flex-1 rounded-full bg-zinc-800 flex items-center cursor-pointer">
        <div className="absolute inset-0 overflow-hidden rounded-full pointer-events-none">
          {clampedBuffer > 0 && (
            <div
              className={`absolute inset-y-0 left-0 rounded-full transition-[width,opacity] duration-300 ${
                isBuffering ? 'bg-white/40 animate-pulse' : 'bg-white/25'
              }`}
              style={{ width: `${clampedBuffer}%` }}
            />
          )}
          <div
            className="relative z-10 h-full rounded-full bg-amber-400 group-hover:bg-amber-300 transition-colors"
            style={{ width: `${progress}%` }}
          />
        </div>
        <div
          className={`absolute z-20 h-3.5 w-3.5 -ml-1.75 rounded-full bg-white shadow-lg pointer-events-none transition-[opacity,transform] duration-150 ${isDraggingThisTrack ? 'opacity-100 scale-110' : 'opacity-0 group-hover:opacity-100'}`}
          style={{ left: `${progress}%` }}
        />
        <input
          type="range"
          min="0"
          max={duration}
          value={Math.min(displayPosition, duration)}
          disabled={controlsDisabled || isBuffering || duration <= 0}
          onPointerDown={(e) => {
            isDraggingRef.current = true;
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch { /* ignore unsupported capture */ }
            const val = Number(e.currentTarget.value);
            latestDragValueRef.current = val;
            setLocalSeek({ trackKey, value: val });
          }}
          onPointerUp={(e) => {
            if (!isDraggingRef.current) return;
            const val = latestDragValueRef.current ?? Number((e.target as HTMLInputElement).value);
            void finishSeek(val);
          }}
          onPointerCancel={(e) => {
            if (!isDraggingRef.current) return;
            const val = latestDragValueRef.current ?? Number((e.target as HTMLInputElement).value);
            void finishSeek(val);
          }}
          onChange={(e) => {
            const val = Number(e.target.value);
            latestDragValueRef.current = val;
            setLocalSeek({ trackKey, value: val });
          }}
          onKeyUp={(e) => {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
              void finishSeek(Number(e.currentTarget.value));
            }
          }}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
        />
      </div>
      <span className="w-10 tabular-nums">{formatTime(duration)}</span>
    </div>
  );
}

export function GlobalPlayer() {
  const { state, connectionStatus, connectionError, sendCommand, handleVolumeChange } = usePlayer();
  const { guilds, selectedGuild } = useGuilds();

  const [showPlaylistMenu, setShowPlaylistMenu] = useState(false);
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const [localVolume, setLocalVolume] = useState<number | null>(null);
  const [isTogglingPreload, setIsTogglingPreload] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [optimisticPreload, setOptimisticPreload] = useState<{ guildId: string; value: boolean } | null>(null);
  const volumeThrottleRef = useRef<number>(0);
  const pendingVolumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestVolumeRef = useRef<number | null>(null);

  const activeGuildDbId = guilds.find((g) => g.guild?.discord_guild_id === selectedGuild)?.guild_id ?? null;

  useEffect(() => {
    let active = true;
    const personalReq = api.get<PlaylistSummary[]>('/playlists').catch(() => [] as PlaylistSummary[]);
    const serverReq = activeGuildDbId
      ? api.get<PlaylistSummary[]>(`/guilds/${activeGuildDbId}/playlists`).catch(() => [] as PlaylistSummary[])
      : Promise.resolve([] as PlaylistSummary[]);

    void Promise.all([personalReq, serverReq]).then(([personal, server]) => {
      if (!active) return;
      const merged: PlaylistSummary[] = [];
      const seen = new Set<number>();
      for (const p of [...(Array.isArray(personal) ? personal : []), ...(Array.isArray(server) ? server : [])]) {
        if (!seen.has(p.id)) {
          seen.add(p.id);
          merged.push(p);
        }
      }
      setPlaylists(merged);
    });

    return () => {
      active = false;
      if (pendingVolumeTimerRef.current) clearTimeout(pendingVolumeTimerRef.current);
    };
  }, [activeGuildDbId, showPlaylistMenu]);

  const track = state?.current_track;
  const currentTitle = getTrackTitle(track);
  const currentAuthor = getTrackAuthor(track);
  const duration = track?.duration_ms || track?.duration || 0;
  const trackKey = `${selectedGuild || ''}:${track?.queue_id || track?.identifier || track?.track_identifier || track?.track_url || ''}`;
  const selectedGuildName = guilds.find((g) => g.guild?.discord_guild_id === selectedGuild)?.guild?.name || 'Select Server';

  const showActionFeedback = (msg: string) => {
    toast.success(msg);
  };

  const handleAddFavorite = async () => {
    if (!track) return;
    try {
      await api.post('/favorites', {
        track_title: currentTitle || 'Unknown Title',
        track_author: currentAuthor || 'Unknown Artist',
        track_url: track.track_url || track.url || track.identifier || 'unknown',
        track_identifier: track.identifier || track.track_identifier || null,
        duration_ms: duration || 0,
        source: track.source || 'unknown',
        artwork_url: track.artwork_url || track.artworkUrl || null,
      });
      showActionFeedback('Added to Favorites');
    } catch (error: unknown) {
      if (isDuplicateError(error)) {
        toast.info('Already in Favorites');
      } else {
        console.error('Add to favorites error:', error);
        toast.error('Failed to add favorite');
      }
    }
  };

  const handleAddPlaylist = async (playlistId: number) => {
    if (!track) return;
    try {
      await api.post(`/playlists/${playlistId}/tracks`, {
        track_title: currentTitle || 'Unknown Title',
        track_author: currentAuthor || 'Unknown Artist',
        track_url: track.track_url || track.url || track.identifier || 'unknown',
        track_identifier: track.identifier || track.track_identifier || null,
        duration_ms: track.duration_ms || track.duration || duration || 0,
        source: track.source || 'unknown',
        artwork_url: track.artwork_url || track.artworkUrl || null,
      });
      setShowPlaylistMenu(false);
      showActionFeedback('Added to Playlist');
    } catch (error: unknown) {
      if (isDuplicateError(error)) {
        toast.info('Already in Playlist');
      } else {
        console.error('Add to playlist error:', error);
        toast.error('Failed to add to playlist');
      }
    }
  };

  const handleDownloadTrack = async () => {
    if (!selectedGuild || !track || isDownloading) return;
    const titleSnapshot = currentTitle || 'track';
    setIsDownloading(true);
    const toastId = `download-${selectedGuild}`;
    toast.loading('Preparing to download', { id: toastId });
    try {
      const { blob, filename } = await api.download(`/player/${selectedGuild}/download`);
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename || `${titleSnapshot}.mp3`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
      toast.success(`Downloaded "${titleSnapshot}"`, { id: toastId });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to download audio.';
      toast.error(message, { id: toastId });
    } finally {
      setIsDownloading(false);
    }
  };

  const serverVolume = state?.volume ?? 100;
  const currentVolume = localVolume ?? serverVolume;
  const controlsDisabled = connectionStatus !== 'connected';
  const isBuffering = Boolean(state?.is_buffering && track);
  const bufferProgress = Math.min(Math.max(state?.buffer_progress ?? (track ? 100 : 0), 0), 100);
  const preloadMode =
    optimisticPreload && optimisticPreload.guildId === selectedGuild
      ? optimisticPreload.value
      : (state?.preload_mode ?? true);

  const runCommand = async (action: string, value?: string | number | boolean | Record<string, unknown>) => {
    if (!(await sendCommand(action, value))) {
      toast.error(connectionError || 'Live player controls are disconnected.', { id: 'player-connection-error' });
    }
  };

  const updateVolume = async (volume: number) => {
    if (!(await handleVolumeChange(volume))) {
      toast.error(connectionError || 'Live player controls are disconnected.', { id: 'player-connection-error' });
    }
  };

  const scheduleVolumeSync = (vol: number, immediate = false) => {
    latestVolumeRef.current = vol;
    setLocalVolume(vol);
    if (pendingVolumeTimerRef.current) {
      clearTimeout(pendingVolumeTimerRef.current);
      pendingVolumeTimerRef.current = null;
    }

    const now = performance.now();
    if (immediate || now - volumeThrottleRef.current >= 120) {
      volumeThrottleRef.current = now;
      void updateVolume(vol).finally(() => {
        if (latestVolumeRef.current === vol) {
          setLocalVolume(null);
        }
      });
      return;
    }

    pendingVolumeTimerRef.current = setTimeout(() => {
      pendingVolumeTimerRef.current = null;
      const latest = latestVolumeRef.current;
      if (latest === null) return;
      volumeThrottleRef.current = performance.now();
      void updateVolume(latest).finally(() => {
        if (latestVolumeRef.current === latest) {
          setLocalVolume(null);
        }
      });
    }, 120);
  };

  if (!selectedGuild) return null;

  return (
    <footer className="fixed bottom-0 left-0 right-0 z-50 shrink-0 border-t border-white/10 bg-black/95 px-4 py-3 backdrop-blur-xl transition-all duration-300">
      <div className="grid items-center gap-4 lg:grid-cols-[minmax(0,280px)_minmax(320px,1fr)_minmax(0,280px)]">
        {/* Left: Track Info */}
        <div className="flex min-w-0 items-center gap-3">
          <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-zinc-800 shadow-md">
            <FallbackImage src={track?.artwork_url || ''} className="object-cover" sizes="56px" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-white">{track ? currentTitle : 'Nothing playing'}</p>
            <p className="truncate text-xs text-zinc-400">{track ? currentAuthor : selectedGuildName}</p>
            {connectionError ? <p className="truncate text-[11px] text-red-300" title={connectionError}>{connectionError}</p> : controlsDisabled ? <p className="truncate text-[11px] text-red-300">Live controls disconnected</p> : null}
          </div>
        </div>

        {/* Center: Controls & Scrubber */}
        <div className="mx-auto w-full max-w-2xl">
          <div className="mb-2 flex items-center justify-center gap-5">
            <button onClick={handleAddFavorite} title="Add to Favorites" className="text-zinc-400 transition hover:text-emerald-400 hover:scale-110">
              <Icon name="star" className="h-4 w-4" />
            </button>
            <button disabled={controlsDisabled || !track} onClick={() => void runCommand('shuffle')} title="Shuffle" className="text-zinc-400 transition hover:text-white hover:scale-110 disabled:cursor-not-allowed disabled:opacity-40">
              <Icon name="shuffle" className="h-4 w-4" />
            </button>
            <button disabled={controlsDisabled || !track} onClick={() => void runCommand('previous')} title="Previous / Restart" className="text-zinc-300 transition hover:text-white hover:scale-110 disabled:cursor-not-allowed disabled:opacity-40">
              <Icon name="skip-back" className="h-5 w-5" />
            </button>
            <button
              disabled={controlsDisabled || !track || isBuffering}
              onClick={() => void runCommand(state?.is_playing ? 'pause' : 'resume')}
              title={isBuffering ? `Buffering (${bufferProgress}%)` : state?.is_playing ? 'Pause' : 'Resume'}
              aria-busy={isBuffering}
              className={`flex h-10 w-10 items-center justify-center rounded-full bg-white text-black transition ${
                isBuffering
                  ? 'cursor-wait'
                  : 'hover:scale-105 disabled:cursor-not-allowed disabled:opacity-40'
              }`}
            >
              <Icon
                name={isBuffering ? 'loader' : state?.is_playing ? 'pause' : 'play'}
                className={isBuffering ? 'h-5 w-5 animate-spin' : 'h-5 w-5'}
              />
            </button>
            <button disabled={controlsDisabled || !track} onClick={() => void runCommand('skip')} title="Skip" className="text-zinc-300 transition hover:text-white hover:scale-110 disabled:cursor-not-allowed disabled:opacity-40">
              <Icon name="skip-forward" className="h-5 w-5" />
            </button>
            <button disabled={controlsDisabled || !track} onClick={() => void runCommand('loop', state?.loop_mode === 'queue' ? 'off' : 'queue')} title="Loop" className={`${state?.loop_mode !== 'off' ? 'text-emerald-400' : 'text-zinc-400 transition hover:text-white'} disabled:cursor-not-allowed disabled:opacity-40`}>
              <Icon name="repeat" className="h-4 w-4" />
            </button>
            <button onClick={() => setShowPlaylistMenu(true)} title="Add to Playlist" className="text-zinc-400 transition hover:text-emerald-400 hover:scale-110">
              <Icon name="plus" className="h-4 w-4" />
            </button>
          </div>

          <PlaybackScrubber
            duration={duration}
            trackKey={trackKey}
            controlsDisabled={controlsDisabled}
            isBuffering={isBuffering}
            bufferProgress={bufferProgress}
            connectionError={connectionError}
          />
        </div>

        {/* Right: Volume & Extras */}
        <div className="flex items-center justify-end gap-4">
          <button
            type="button"
            role="switch"
            aria-checked={preloadMode}
            aria-label={preloadMode ? 'Full Buffer mode enabled' : 'Instant stream mode enabled'}
            disabled={controlsDisabled}
            onClick={() => {
              if (isTogglingPreload) return;
              const nextMode = !preloadMode;
              const targetGuild = selectedGuild;
              setIsTogglingPreload(true);
              setOptimisticPreload({ guildId: targetGuild, value: nextMode });
              void runCommand('preload_mode', nextMode).finally(() => {
                setIsTogglingPreload(false);
                setOptimisticPreload((prev) =>
                  prev && prev.guildId === targetGuild && prev.value === nextMode ? null : prev
                );
              });
            }}
            title={
              preloadMode
                ? 'Full Preload Mode: buffers entire song before playing (switch for instant stream mode)'
                : 'Instant Mode: plays immediately using fast stream (switch for full preload mode)'
            }
            className="group flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-zinc-400 transition hover:text-white disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-1 focus-visible:ring-white/30 rounded"
          >
            <span className="inline-grid items-center whitespace-nowrap text-right">
              <span
                aria-hidden={!preloadMode}
                className={`col-start-1 row-start-1 transition-opacity duration-200 group-hover:text-white ${
                  preloadMode ? 'opacity-100' : 'opacity-0 pointer-events-none'
                }`}
              >
                Full Buffer
              </span>
              <span
                aria-hidden={preloadMode}
                className={`col-start-1 row-start-1 transition-opacity duration-200 group-hover:text-white ${
                  preloadMode ? 'opacity-0 pointer-events-none' : 'opacity-100'
                }`}
              >
                Instant
              </span>
            </span>
            <span
              className={`relative inline-flex h-3 w-5 shrink-0 items-center rounded-full transition-colors duration-200 ${
                preloadMode ? 'bg-white group-hover:bg-amber-400' : 'bg-zinc-800'
              }`}
            >
              <span
                className={`inline-block h-2 w-2 rounded-full transition-transform duration-200 ${
                  preloadMode ? 'translate-x-2.5 bg-black' : 'translate-x-0.5 bg-zinc-400'
                }`}
              />
            </span>
          </button>
          <button
            type="button"
            disabled={!selectedGuild || !track || isDownloading}
            onClick={() => void handleDownloadTrack()}
            title={isDownloading ? 'Preparing to download' : 'Download current track'}
            aria-label="Download current track"
            aria-busy={isDownloading}
            className="text-zinc-400 transition hover:text-white disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-1 focus-visible:ring-white/30 rounded"
          >
            <Icon name={isDownloading ? 'loader' : 'download'} className={isDownloading ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
          </button>
          <div className="flex items-center gap-2 w-32">
            <button
              onClick={() => {
                const newVol = currentVolume === 0 ? 100 : 0;
                scheduleVolumeSync(newVol, true);
              }}
              disabled={controlsDisabled}
              className="text-zinc-400 transition hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon name={currentVolume === 0 ? 'volume-x' : currentVolume < 50 ? 'volume-1' : 'volume-2'} className="h-4 w-4" />
            </button>
            <div className="relative h-1.5 flex-1 rounded-full bg-zinc-800 group">
              <div className="absolute inset-y-0 left-0 rounded-full bg-white group-hover:bg-amber-400 transition-colors" style={{ width: `${currentVolume}%` }} />
              <input
                type="range"
                min="0"
                max="100"
                value={currentVolume}
                disabled={controlsDisabled}
                onChange={(e) => {
                  scheduleVolumeSync(Number(e.target.value));
                }}
                onPointerUp={(e) => {
                  scheduleVolumeSync(Number((e.target as HTMLInputElement).value), true);
                }}
                onPointerCancel={(e) => {
                  scheduleVolumeSync(Number((e.target as HTMLInputElement).value), true);
                }}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
              />
            </div>
          </div>
        </div>
      </div>

      {showPlaylistMenu && createPortal(
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 pointer-events-auto animate-fade-in" onClick={(e) => { if (e.target === e.currentTarget) setShowPlaylistMenu(false) }}>
          <div className="relative w-full max-w-md overflow-hidden rounded-2xl bg-zinc-900 border border-white/10 shadow-2xl flex flex-col animate-in fade-in zoom-in-95 duration-200">
            <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(245,158,11,0.15),_transparent_80%)] pointer-events-none" />

            <div className="relative px-6 py-5 border-b border-white/5 flex justify-between items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <h3 className="text-lg font-semibold tracking-tight text-white">Add to Playlist</h3>
                <p className="text-xs text-zinc-400 truncate">For &quot;{currentTitle}&quot;</p>
              </div>
              <button onClick={() => setShowPlaylistMenu(false)} className="p-1.5 rounded-lg hover:bg-white/10 text-zinc-400 hover:text-white transition shrink-0">
                <Icon name="x" className="w-4 h-4" />
              </button>
            </div>

            <div className="relative p-2 h-[300px] overflow-y-auto">
              {playlists.length === 0 ? (
                <div className="p-8 h-full flex flex-col items-center justify-center text-center">
                  <div className="w-12 h-12 rounded-full bg-white/5 flex items-center justify-center mb-3">
                    <Icon name="disc" className="w-6 h-6 text-zinc-500" />
                  </div>
                  <p className="text-zinc-300 font-semibold">No playlists found</p>
                  <p className="text-xs text-zinc-500 mt-1">Create a playlist first</p>
                </div>
              ) : (
                <div className="space-y-1 p-2">
                  {playlists.map((playlist) => (
                    <button
                      key={playlist.id}
                      onClick={() => handleAddPlaylist(playlist.id)}
                      className="w-full flex items-center gap-4 p-3 rounded-xl hover:bg-white/5 transition group text-left"
                    >
                      <div className="w-10 h-10 rounded-lg bg-black/40 flex items-center justify-center group-hover:bg-amber-500/20 group-hover:text-amber-400 text-zinc-500 transition shadow-inner shrink-0">
                        <Icon name="disc" className="w-5 h-5" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-semibold text-zinc-200 group-hover:text-white transition truncate">{playlist.name}</p>
                        <p className="text-xs text-zinc-500 mt-0.5">
                          {playlist.track_count || 0} tracks &bull; <span className="capitalize">{playlist.playlist_type}</span> Playlist
                        </p>
                      </div>
                      <Icon name="plus" className="w-4 h-4 text-zinc-600 group-hover:text-amber-400 transition shrink-0" />
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </footer>
  );
}
