'use client';

import { useCallback, useEffect, useMemo, useReducer, useRef, useState, Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { api, ApiError } from '@/lib/api';
import { fetchCached, getCached, invalidateCache, prefetchApi } from '@/lib/cache';
import type { PlayerTrack, PlaylistSummary, PlaylistDetail, PlaylistTrack } from '@/lib/types';
import { Icon } from '@/components/icons';
import { useGuilds } from '@/context/GuildContext';
import { FallbackImage } from '@/components/FallbackImage';
import { usePlayer } from '@/context/PlayerContext';

type DisplayPlaylist = Omit<PlaylistDetail, 'id'> & { id: number | string };

interface CreatePlaylistPayload {
  name: string;
  playlist_type: 'personal' | 'server';
  owner_guild_id?: number;
}

interface ImportPlaylistPayload {
  url: string;
  playlist_type: 'personal' | 'server';
  owner_guild_id?: number;
}

interface ImageImportResponse extends PlaylistSummary {
  detected_count: number;
  matched_count: number;
  added_count: number;
  skipped_count: number;
  detected_queries: string[];
  unmatched_queries: string[];
}

const MAX_IMPORT_IMAGE_BYTES = 8 * 1024 * 1024;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getErrorMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return fallback;
}

function shuffleArray<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function isPlaylistImportUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    if ((host === 'open.spotify.com' || host === 'spotify.com') && parsed.pathname.includes('playlist')) {
      return true;
    }
    if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(host)) {
      return Boolean(parsed.searchParams.get('list')?.trim());
    }
  } catch {
    return false;
  }
  return false;
}

function PlaylistsContent() {
  const { guilds, selectedGuild } = useGuilds();
  const activeGuildRecord = guilds.find(g => g.guild?.discord_guild_id === selectedGuild);
  const activeGuildDbId = activeGuildRecord?.guild_id ?? null;
  const serverPlaylistsPath = activeGuildDbId ? `/guilds/${activeGuildDbId}/playlists` : null;

  const [personalPlaylists, setPersonalPlaylists] = useState<PlaylistSummary[]>(() => getCached<PlaylistSummary[]>('/playlists') ?? []);
  const [serverPlaylists, setServerPlaylists] = useState<PlaylistSummary[]>(() =>
    serverPlaylistsPath ? (getCached<PlaylistSummary[]>(serverPlaylistsPath) ?? []) : []
  );
  const [activeTab, setActiveTab] = useState<'personal' | 'server'>('personal');
  const [showCreate, setShowCreate] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [importUrl, setImportUrl] = useState('');
  const [importImage, setImportImage] = useState<File | null>(null);
  const [importImagePreview, setImportImagePreview] = useState<string | null>(null);
  const [importPlaylistName, setImportPlaylistName] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [isDraggingImage, setIsDraggingImage] = useState(false);
  const [importing, setImporting] = useState(false);
  const importFileInputRef = useRef<HTMLInputElement | null>(null);
  const [showDropdown, setShowDropdown] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [feedbackId, setFeedbackId] = useState<string | null>(null);
  const [shuffleEnabled, setShuffleEnabled] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [listRevision, reloadList] = useReducer((revision: number) => revision + 1, 0);
  const [detailRevision, reloadDetail] = useReducer((revision: number) => revision + 1, 0);

  const blurAfterClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.blur();
  };

  const searchParams = useSearchParams();
  const router = useRouter();
  const initialId = searchParams.get('id');
  const initialName = searchParams.get('name');
  const initialType = searchParams.get('type');

  const parsedId = Number(initialId);
  const savedId = initialType !== 'dynamic' && Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : null;
  const [detail, setDetail] = useState<{ id: number; data?: PlaylistDetail; error?: string } | null>(null);

  const fetchPlaylists = useCallback(async (force = false) => {
    let firstError: string | null = null;
    const personalPromise = fetchCached<PlaylistSummary[]>('/playlists', { force }).catch((error: unknown) => {
      firstError = getErrorMessage(error, 'Failed to load personal playlists.');
      return getCached<PlaylistSummary[]>('/playlists') ?? [];
    });
    const serverPromise = serverPlaylistsPath
      ? fetchCached<PlaylistSummary[]>(serverPlaylistsPath, { force }).catch((error: unknown) => {
          firstError ??= getErrorMessage(error, 'Failed to load server playlists.');
          return getCached<PlaylistSummary[]>(serverPlaylistsPath) ?? [];
        })
      : Promise.resolve<PlaylistSummary[]>([]);

    const [personal, server] = await Promise.all([personalPromise, serverPromise]);
    return { personal, server, error: firstError };
  }, [serverPlaylistsPath]);

  useEffect(() => {
    let cancelled = false;
    void fetchPlaylists(listRevision > 0).then(({ personal, server, error }) => {
      if (!cancelled) {
        setPersonalPlaylists(personal);
        setServerPlaylists(server);
        setListError(error);
      }
    });
    return () => { cancelled = true; };
  }, [fetchPlaylists, listRevision]);

  useEffect(() => {
    if (savedId === null) return;
    let active = true;
    const path = `/playlists/${savedId}`;
    const cachedDetail = getCached<PlaylistDetail>(path);
    void fetchCached<PlaylistDetail>(path, { force: detailRevision > 0 }).then(data => {
      if (active) setDetail({ id: savedId, data });
    }).catch((error: unknown) => {
      if (active && !cachedDetail) setDetail({ id: savedId, error: getErrorMessage(error, 'Failed to load playlist.') });
    });
    return () => { active = false; };
  }, [savedId, detailRevision]);

  useEffect(() => {
    return () => {
      if (importImagePreview) URL.revokeObjectURL(importImagePreview);
    };
  }, [importImagePreview]);

  const clearImportImage = useCallback(() => {
    setImportImage(null);
    setImportImagePreview((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    if (importFileInputRef.current) importFileInputRef.current.value = '';
  }, []);

  const resetImportModal = useCallback(() => {
    setImportUrl('');
    setImportPlaylistName('');
    setImportError(null);
    setIsDraggingImage(false);
    clearImportImage();
  }, [clearImportImage]);

  const closeImportModal = useCallback(() => {
    if (importing) return;
    setShowImportModal(false);
    resetImportModal();
  }, [importing, resetImportModal]);

  const attachImportImage = useCallback((file: File) => {
    if (!file.type.startsWith('image/')) {
      setImportError('Please paste or select a valid image (PNG, JPG, WebP).');
      return;
    }
    if (file.size > MAX_IMPORT_IMAGE_BYTES) {
      setImportError(`Image is too large (max ${MAX_IMPORT_IMAGE_BYTES / (1024 * 1024)} MB).`);
      return;
    }
    const previewUrl = URL.createObjectURL(file);
    setImportImage(file);
    setImportImagePreview((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return previewUrl;
    });
    setImportUrl('');
    setImportError(null);
  }, []);

  const handleImportPaste = useCallback((e: React.ClipboardEvent<HTMLElement>) => {
    if (importing) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
    if (!imageItem) return;

    const file = imageItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    attachImportImage(file);
  }, [importing, attachImportImage]);

  const handleImportDrop = useCallback((e: React.DragEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingImage(false);
    if (importing) return;
    const file = e.dataTransfer?.files?.[0];
    if (file) attachImportImage(file);
  }, [importing, attachImportImage]);

  const runImageImport = async (file: File) => {
    setImporting(true);
    setImportError(null);
    try {
      const formData = new FormData();
      const extension = file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
      const namedFile = file.name ? file : new File([file], `screenshot.${extension}`, { type: file.type || 'image/png' });
      formData.append('file', namedFile);

      let result: ImageImportResponse;
      if (savedId !== null) {
        result = await api.upload<ImageImportResponse>(`/playlists/${savedId}/import-image`, formData);
        invalidateCache(`/playlists/${savedId}`);
        reloadDetail();
      } else {
        formData.append('playlist_type', activeTab);
        if (importPlaylistName.trim()) {
          formData.append('name', importPlaylistName.trim());
        }
        if (activeTab === 'server') {
          const g = guilds.find(g => g.guild?.discord_guild_id === selectedGuild);
          if (!g || !g.guild_id) {
            setImportError('Cannot import server playlist: no server selected.');
            return;
          }
          formData.append('owner_guild_id', String(g.guild_id));
        }
        result = await api.upload<ImageImportResponse>('/playlists/import-image', formData);
        invalidateCache('/playlists');
        if (serverPlaylistsPath) invalidateCache(serverPlaylistsPath);
        router.push(`/playlists?id=${result.id}&name=${encodeURIComponent(result.name)}`);
      }

      const extras: string[] = [];
      if (result.skipped_count > 0) extras.push(`${result.skipped_count} duplicate`);
      if (result.unmatched_queries?.length > 0) extras.push(`${result.unmatched_queries.length} unmatched`);
      const suffix = extras.length > 0 ? ` (${extras.join(', ')})` : '';
      toast.success(
        `Imported ${result.added_count} ${result.added_count === 1 ? 'track' : 'tracks'} from screenshot${suffix}`
      );

      setShowImportModal(false);
      resetImportModal();
      reloadList();
    } catch (err: unknown) {
      const msg = getErrorMessage(err, 'Failed to scan screenshot.');
      setImportError(msg);
      toast.error(msg);
    } finally {
      setImporting(false);
    }
  };

  const runPlaylistImport = async (rawUrl: string) => {
    const cleanUrl = rawUrl.trim();
    if (!cleanUrl) return;
    setImporting(true);
    setImportError(null);

    try {
      if (savedId !== null) {
        await api.post(`/playlists/${savedId}/import`, { url: cleanUrl });
        invalidateCache(`/playlists/${savedId}`);
        reloadDetail();
      } else {
        const payload: ImportPlaylistPayload = { url: cleanUrl, playlist_type: activeTab };
        if (activeTab === 'server') {
          const g = guilds.find(g => g.guild?.discord_guild_id === selectedGuild);
          if (!g || !g.guild_id) {
            setImportError('Cannot import server playlist: no server selected.');
            return;
          }
          payload.owner_guild_id = g.guild_id;
        }
        const p = await api.post<PlaylistSummary>('/playlists/import', payload);
        invalidateCache('/playlists');
        if (serverPlaylistsPath) invalidateCache(serverPlaylistsPath);
        router.push(`/playlists?id=${p.id}&name=${encodeURIComponent(p.name)}`);
      }

      resetImportModal();
      setNewName('');
      setShowImportModal(false);
      setShowCreate(false);
      reloadList();
    } catch (err: unknown) {
      const msg = getErrorMessage(err, 'Failed to import playlist.');
      setImportError(msg);
      toast.error(msg);
    } finally {
      setImporting(false);
    }
  };

  const createPlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = newName.trim();
    if (!trimmedName) return;

    if (isPlaylistImportUrl(trimmedName)) {
      await runPlaylistImport(trimmedName);
      return;
    }

    const payload: CreatePlaylistPayload = { name: trimmedName, playlist_type: activeTab };

    if (activeTab === 'server') {
      const g = guilds.find(g => g.guild?.discord_guild_id === selectedGuild);
      if (!g || !g.guild_id) {
        alert("Cannot create server playlist: no server selected.");
        return;
      }
      payload.owner_guild_id = g.guild_id;
    }

    try {
      await api.post('/playlists', payload);
      invalidateCache('/playlists');
      if (serverPlaylistsPath) invalidateCache(serverPlaylistsPath);
      setNewName('');
      setShowCreate(false);
      reloadList();
    } catch (err: unknown) {
      alert(getErrorMessage(err, "Failed to create playlist. You might not have DJ/Admin permissions."));
    }
  };

  const importPlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (importImage) {
      await runImageImport(importImage);
      return;
    }
    await runPlaylistImport(importUrl);
  };

  const { state } = usePlayer();
  const track = state?.current_track;
  const queue = state?.queue;

  const mix = useMemo<DisplayPlaylist | null>(() => {
    if (initialType !== 'dynamic' || !initialId || !initialName) return null;
    const currentQueue = queue ?? [];
    let items: PlayerTrack[] = [];
    if (initialId === 'daily-mix') {
      items = (track ? [track, ...currentQueue] : currentQueue).slice(0, 6);
    } else if (initialId === 'quick-picks') {
      items = currentQueue.slice(0, 8).reverse();
    } else if (initialId === 'listen-again') {
      items = currentQueue.slice(2, 10);
    }
    return {
      id: initialId,
      name: initialName,
      playlist_type: 'server',
      track_count: items.length,
      tracks: items.map((item, index) => {
        const trackUrl = item.track_url || item.url || '';
        return {
          id: index, playlist_id: initialId, position: index,
          track_title: item.track_title || item.title || 'Unknown Track',
          track_author: item.track_author || item.author || 'Unknown Artist',
          track_url: trackUrl,
          track_identifier: item.track_identifier || item.identifier || null,
          source: item.source || (trackUrl.includes('spotify') ? 'spotify' : 'youtube'),
          duration_ms: item.duration_ms || item.duration || 0,
          artwork_url: item.artwork_url || item.artworkUrl || '',
        };
      }),
    };
  }, [initialId, initialName, initialType, track, queue]);

  const currentDetail = detail?.id === savedId ? detail : null;
  const cachedPlaylistDetail = savedId !== null ? getCached<PlaylistDetail>(`/playlists/${savedId}`) : undefined;
  const selectedPlaylist = mix ?? currentDetail?.data ?? cachedPlaylistDetail;
  const detailView = savedId !== null || !!mix;
  const loadError = detailView ? currentDetail?.error : listError;

  const formatDuration = (ms: number) => {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    return `${m}:${(s % 60).toString().padStart(2, '0')}`;
  };

  const handlePlay = async (track: PlaylistTrack, action: 'play' | 'queue' | 'play-from', trackIndex?: number) => {
    if (!selectedGuild) return alert("Please select a server at the top right.");
    try {
      if (action !== 'play-from' || trackIndex === undefined || !selectedPlaylist?.tracks) {
        await api.post('/player/play', {
          guild_id: selectedGuild,
          track: {
            title: track.track_title,
            author: track.track_author || 'Unknown Artist',
            url: track.track_url,
            identifier: track.track_identifier || undefined,
            duration: track.duration_ms || 0,
            artwork_url: track.artwork_url,
            source: track.source || (track.track_url.includes('spotify') ? 'spotify' : 'youtube'),
          },
          action: action === 'queue' ? 'queue' : 'play',
        });
      } else {
        // Start from clicked track and queue the rest of the playlist
        let tracksToSend: PlaylistTrack[];
        if (shuffleEnabled) {
          const otherTracks = selectedPlaylist.tracks.filter((_, idx) => idx !== trackIndex);
          tracksToSend = [track, ...shuffleArray(otherTracks)];
        } else {
          tracksToSend = selectedPlaylist.tracks.slice(trackIndex);
        }

        const mappedTracks = tracksToSend.map((t) => ({
          title: t.track_title,
          author: t.track_author || 'Unknown Artist',
          url: t.track_url,
          identifier: t.track_identifier || undefined,
          duration: t.duration_ms || 0,
          artwork_url: t.artwork_url,
          source: t.source || (t.track_url.includes('spotify') ? 'spotify' : 'youtube'),
        }));

        await api.post('/player/play', {
          guild_id: selectedGuild,
          tracks: mappedTracks,
          action: 'play',
        });
      }
      setFeedbackId(`${track.id}-${action}`);
      setTimeout(() => setFeedbackId(null), 2000);
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, "Failed to play track."));
    }
  };

  const handleRemoveTrack = async (trackId: number, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!selectedPlaylist || typeof selectedPlaylist.id !== 'number') return;
    try {
      await api.delete(`/playlists/${selectedPlaylist.id}/tracks/${trackId}`);
      invalidateCache(`/playlists/${selectedPlaylist.id}`);
      invalidateCache('/playlists');
      if (serverPlaylistsPath) invalidateCache(serverPlaylistsPath);
      reloadDetail();
      reloadList();
    } catch {
      toast.error("Failed to remove track.");
    }
  };

  const handlePlayPlaylist = async (actionType: 'play' | 'queue') => {
    if (!selectedGuild) {
      toast.error("Please select a server at the top right.");
      return;
    }
    if (!selectedPlaylist || !selectedPlaylist.tracks || selectedPlaylist.tracks.length === 0) {
      toast.info("This playlist is empty.");
      return;
    }

    const tracksToSend = shuffleEnabled ? shuffleArray(selectedPlaylist.tracks) : [...selectedPlaylist.tracks];

    const mappedTracks = tracksToSend.map(t => ({
      title: t.track_title,
      author: t.track_author || 'Unknown Artist',
      url: t.track_url,
      identifier: t.track_identifier || undefined,
      duration: t.duration_ms || 0,
      artwork_url: t.artwork_url,
      source: t.source || (t.track_url.includes('spotify') ? 'spotify' : 'youtube'),
    }));

    try {
      await api.post('/player/play', {
        guild_id: selectedGuild,
        tracks: mappedTracks,
        action: actionType,
      });
      toast.success(actionType === 'play' ? `Playing playlist: ${selectedPlaylist.name}` : `Queued playlist: ${selectedPlaylist.name}`);
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, "Failed to play playlist."));
    }
  };

  const executeDeletePlaylist = async () => {
    if (!selectedPlaylist || typeof selectedPlaylist.id !== 'number') return;

    try {
      await api.delete(`/playlists/${selectedPlaylist.id}`);
      invalidateCache(`/playlists/${selectedPlaylist.id}`);
      invalidateCache('/playlists');
      if (serverPlaylistsPath) invalidateCache(serverPlaylistsPath);
      setShowDeleteModal(false);
      router.replace('/playlists');
      reloadList();
      toast.success("Playlist deleted");
    } catch (err: unknown) {
      toast.error(getErrorMessage(err, "Failed to delete playlist."));
    }
  };

  const displayedPlaylists = activeTab === 'personal' ? personalPlaylists : serverPlaylists;

  return (
    <div className="absolute top-2 bottom-2 left-2 right-2 flex justify-center pointer-events-none animate-fade-in">
      <div className="w-full h-full pointer-events-auto text-white flex min-h-0 flex-1 flex-col gap-2">
            <section className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden rounded-lg bg-[#121212] relative">

              {loadError ? (
                <div className="relative z-20 m-4 flex items-center justify-between gap-4 rounded-2xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-200">
                  <span>{loadError}</span>
                  <button onClick={detailView ? reloadDetail : reloadList} className="shrink-0 rounded-full bg-white/10 px-3 py-1.5 font-semibold text-white transition hover:bg-white/15">Retry</button>
                </div>
              ) : null}

              {/* Main Content Area */}
              <div className="p-4 md:p-6 pb-24 md:pb-32 lg:pb-32">
                {detailView && (
                  <div className="flex flex-wrap items-center justify-between gap-4 mb-5 pb-4 border-b border-white/5">
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <Link
                        href={mix ? '/' : '/playlists'}
                        className="p-2 rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 transition shrink-0"
                        title={mix ? 'Back to Now Playing' : 'Back to Playlists'}
                        aria-label={mix ? 'Back to Now Playing' : 'Back to Playlists'}
                      >
                        <Icon name="arrow-left" className="w-4 h-4" />
                      </Link>
                      <div className="flex items-baseline gap-2.5 min-w-0">
                        <h1 className="text-xl font-bold tracking-tight text-white truncate">
                          {selectedPlaylist?.name ?? (initialName || 'Playlist')}
                        </h1>
                        <span className="text-xs font-medium text-zinc-400 whitespace-nowrap shrink-0">
                          {selectedPlaylist
                            ? `${selectedPlaylist.track_count || 0} tracks • ${selectedPlaylist.playlist_type}`
                            : (loadError ? '' : 'Loading…')}
                        </span>
                      </div>
                    </div>
                    {selectedPlaylist && (
                      <div className="flex items-center gap-3 shrink-0">
                        <button
                          onMouseDown={blurAfterClick}
                          onClick={() => handlePlayPlaylist('play')}
                          className="w-10 h-10 bg-emerald-500 text-black rounded-full flex items-center justify-center hover:scale-105 hover:bg-emerald-400 transition-transform shadow-lg shrink-0 focus:outline-none"
                          title="Play"
                        >
                          <Icon name="play" className="w-4 h-4 fill-black ml-0.5" />
                        </button>
                        <button
                          onMouseDown={blurAfterClick}
                          onClick={() => setShuffleEnabled(!shuffleEnabled)}
                          className={`p-2 transition-all shrink-0 focus:outline-none ${shuffleEnabled ? 'text-emerald-500 hover:text-emerald-400 hover:scale-105' : 'text-zinc-500 hover:text-zinc-400 hover:scale-105'}`}
                          title={shuffleEnabled ? 'Disable Shuffle' : 'Enable Shuffle'}
                        >
                          <Icon name="shuffle" className="w-5 h-5" />
                        </button>

                        <div className="relative">
                          <button
                            onMouseDown={blurAfterClick}
                            onClick={() => setShowDropdown(!showDropdown)}
                            className="p-2 text-zinc-400 hover:text-white transition-colors shrink-0 focus:outline-none"
                            title="More options"
                          >
                            <Icon name="more-horizontal" className="w-5 h-5" />
                          </button>

                          {showDropdown && (
                            <>
                              <div className="fixed inset-0 z-40" onClick={() => setShowDropdown(false)} />
                              <div className="absolute top-full right-0 mt-2 w-56 bg-zinc-900 border border-white/10 rounded-2xl shadow-2xl z-50 overflow-hidden animate-in fade-in zoom-in-95 duration-200">
                                <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(16,185,129,0.15),_transparent_80%)] pointer-events-none" />
                                <div className="relative p-1">
                                  <button
                                    onMouseDown={blurAfterClick}
                                    onClick={() => { handlePlayPlaylist('queue'); setShowDropdown(false); }}
                                    className="w-full px-4 py-3 text-left text-sm text-zinc-200 hover:bg-white/5 rounded-xl flex items-center gap-3 transition-colors font-semibold focus:outline-none"
                                  >
                                    <Icon name="list-plus" className="w-4 h-4 text-emerald-400" />
                                    Add to queue
                                  </button>
                                  {savedId !== null && (
                                    <>
                                      <button
                                        onClick={() => { setShowImportModal(true); setShowDropdown(false); }}
                                        className="w-full px-4 py-3 text-left text-sm text-zinc-200 hover:bg-white/5 rounded-xl flex items-center gap-3 transition-colors font-semibold"
                                      >
                                        <Icon name="plus" className="w-4 h-4 text-emerald-400" />
                                        Import Tracks
                                      </button>
                                      <div className="h-px bg-white/5 my-1 mx-2" />
                                      <button
                                        onClick={() => { setShowDeleteModal(true); setShowDropdown(false); }}
                                        className="w-full px-4 py-3 text-left text-sm text-red-400 hover:bg-red-500/10 rounded-xl flex items-center gap-3 transition-colors font-semibold"
                                      >
                                        <Icon name="trash" className="w-4 h-4 text-red-400" />
                                        Delete
                                      </button>
                                    </>
                                  )}
                                </div>
                              </div>
                            </>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {!detailView && (
                  <div className="flex flex-wrap items-center justify-between gap-4 mb-5 border-b border-white/5 pb-3">
                    <div role="tablist" aria-label="Playlist type" className="flex items-center gap-6">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === 'personal'}
                        onClick={() => setActiveTab('personal')}
                        className={`relative flex h-9 items-center gap-1.5 text-sm font-semibold transition-colors cursor-pointer ${
                          activeTab === 'personal' ? 'text-white' : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        <span>Personal</span>
                        <span className={`text-xs tabular-nums ${activeTab === 'personal' ? 'text-emerald-400' : 'text-zinc-500'}`}>
                          {personalPlaylists.length}
                        </span>
                        <span
                          className={`absolute -bottom-[13px] left-0 right-0 h-0.5 rounded-full bg-emerald-400 transition-opacity duration-200 ${
                            activeTab === 'personal' ? 'opacity-100' : 'opacity-0'
                          }`}
                        />
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === 'server'}
                        onClick={() => setActiveTab('server')}
                        className={`relative flex h-9 items-center gap-1.5 text-sm font-semibold transition-colors cursor-pointer ${
                          activeTab === 'server' ? 'text-white' : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        <span>Server</span>
                        <span className={`text-xs tabular-nums ${activeTab === 'server' ? 'text-emerald-400' : 'text-zinc-500'}`}>
                          {serverPlaylists.length}
                        </span>
                        <span
                          className={`absolute -bottom-[13px] left-0 right-0 h-0.5 rounded-full bg-emerald-400 transition-opacity duration-200 ${
                            activeTab === 'server' ? 'opacity-100' : 'opacity-0'
                          }`}
                        />
                      </button>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <button
                        type="button"
                        onClick={() => setShowImportModal(true)}
                        className="inline-flex h-9 w-[108px] items-center justify-center gap-1.5 rounded-xl bg-white/10 text-sm font-semibold leading-none text-white transition hover:bg-white/15 shrink-0 cursor-pointer"
                      >
                        <Icon name="download" strokeWidth={2} className="block h-[14px] w-[14px] text-emerald-400 shrink-0" />
                        <span className="leading-none">Import</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowCreate(true)}
                        className="inline-flex h-9 w-[108px] items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-emerald-500 to-emerald-600 text-sm font-semibold leading-none text-emerald-950 shadow-lg transition hover:from-emerald-400 hover:to-emerald-500 shrink-0 cursor-pointer"
                      >
                        <Icon name="plus" strokeWidth={2} className="block h-[17px] w-[17px] text-emerald-950 shrink-0" />
                        <span className="leading-none">Create</span>
                      </button>
                    </div>
                  </div>
                )}

                {selectedPlaylist ? (
                  <div className="space-y-2">
                    {selectedPlaylist.tracks?.length > 0 ? (
                      selectedPlaylist.tracks.map((t, i) => (
                        <div key={t.id} className="flex items-center gap-4 p-3 rounded-xl hover:bg-white/5 transition group">
                          <span className="w-6 text-center text-sm font-medium text-zinc-500 group-hover:text-white">{i + 1}</span>
                          <div className="w-12 h-12 rounded bg-zinc-800 shrink-0 overflow-hidden relative">
                            <FallbackImage src={t.artwork_url} className="object-cover" sizes="48px" />
                          </div>
                          <div className="flex-1 min-w-0 pr-4">
                            <p className="text-sm font-semibold text-white truncate group-hover:text-emerald-400 transition">{t.track_title}</p>
                            <p className="text-xs text-zinc-400 truncate mt-0.5">{t.track_author || 'Unknown Artist'}</p>
                          </div>

                          <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button onMouseDown={blurAfterClick} onClick={() => handlePlay(t, 'play')} className="p-2 rounded-full hover:bg-emerald-500 hover:text-emerald-950 text-zinc-300 transition focus:outline-none" title="Play Now">
                              {feedbackId === `${t.id}-play` ? <Icon name="check-circle" className="w-4 h-4" /> : <Icon name="play" className="w-4 h-4" />}
                            </button>
                            <button onMouseDown={blurAfterClick} onClick={() => handlePlay(t, 'play-from', i)} className="p-2 rounded-full hover:bg-emerald-500/20 hover:text-emerald-300 text-zinc-300 transition focus:outline-none" title="Play From Here">
                              {feedbackId === `${t.id}-play-from` ? <Icon name="check-circle" className="w-4 h-4 text-emerald-400" /> : <Icon name="list-play" className="w-4 h-4" />}
                            </button>
                            <button onMouseDown={blurAfterClick} onClick={() => handlePlay(t, 'queue')} className="p-2 rounded-full hover:bg-white/10 text-zinc-300 transition focus:outline-none" title="Add to Queue">
                              {feedbackId === `${t.id}-queue` ? <Icon name="check-circle" className="w-4 h-4 text-emerald-400" /> : <Icon name="list-plus" className="w-4 h-4" />}
                            </button>
                            {savedId !== null && (
                              <button onMouseDown={blurAfterClick} onClick={(e) => handleRemoveTrack(t.id, e)} className="p-2 rounded-full hover:bg-red-500/20 hover:text-red-400 text-zinc-500 transition focus:outline-none" title="Remove from Playlist">
                                <Icon name="x" className="w-4 h-4" />
                              </button>
                            )}
                          </div>

                          <div className="text-xs text-zinc-500 font-medium tabular-nums w-12 text-right">
                            {t.duration_ms ? formatDuration(t.duration_ms) : '--:--'}
                          </div>
                        </div>
                      ))
                    ) : (
                      <div className="py-20 text-center">
                        <p className="text-zinc-400">This playlist is empty.</p>
                      </div>
                    )}
                  </div>
                ) : detailView ? null : (
                  <>
                    {displayedPlaylists.length > 0 ? (
                      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                        {displayedPlaylists.map((p) => (
                          <Link
                            key={p.id}
                            href={`/playlists?id=${p.id}&name=${encodeURIComponent(p.name)}`}
                            onMouseEnter={() => prefetchApi<PlaylistDetail>(`/playlists/${p.id}`)}
                            onFocus={() => prefetchApi<PlaylistDetail>(`/playlists/${p.id}`)}
                            className="group flex min-w-0 items-center gap-3.5 rounded-lg bg-white/10 p-2.5 transition hover:bg-white/18 cursor-pointer"
                          >
                            <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-md bg-black/40 flex items-center justify-center">
                              {p.top_artworks && p.top_artworks.length > 0 ? (
                                <div className={`w-full h-full ${p.top_artworks.length === 1 ? 'block' : 'grid grid-cols-2 grid-rows-2'}`}>
                                  {p.top_artworks.length === 1 ? (
                                    <div className="relative w-full h-full">
                                      <FallbackImage src={p.top_artworks[0]} className="object-cover" sizes="64px" />
                                    </div>
                                  ) : (
                                    Array.from({ length: 4 }).map((_, i) => {
                                      const artwork = p.top_artworks![i] || p.top_artworks![i % p.top_artworks!.length];
                                      return artwork ? (
                                        <div key={i} className="relative w-full h-full">
                                          <FallbackImage src={artwork} className="object-cover" sizes="32px" />
                                        </div>
                                      ) : (
                                        <div key={i} className="bg-zinc-800 w-full h-full" />
                                      );
                                    })
                                  )}
                                </div>
                              ) : (
                                <Icon name="disc" className="h-6 w-6 text-emerald-500/50" />
                              )}
                            </div>
                            <div className="min-w-0 flex-1 pr-1">
                              <p className="truncate text-[15px] font-semibold text-white group-hover:text-emerald-400 transition">{p.name}</p>
                              <p className="truncate text-xs text-zinc-400 mt-0.5">{p.track_count || 0} tracks</p>
                            </div>
                          </Link>
                        ))}
                      </div>
                    ) : (
                      <div className="flex flex-col items-center justify-center py-20 rounded-2xl border border-dashed border-white/10 bg-white/5 flex-1 min-h-[300px]">
                        <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-black/40 text-emerald-500/50">
                          <Icon name="disc" className="h-8 w-8" />
                        </div>
                        <h2 className="text-lg font-semibold text-white">No {activeTab === 'server' ? 'Server' : 'Personal'} Playlists</h2>
                        <p className="text-sm text-zinc-400 mt-2 max-w-md text-center">
                          {activeTab === 'server'
                            ? "Create a server playlist to share tracks with everyone in this Discord server."
                            : "Create your first personal playlist to start saving tracks."}
                        </p>
                        <button onClick={() => setShowCreate(true)} className="mt-6 px-5 py-2.5 bg-white/10 hover:bg-white/20 transition rounded-xl text-sm font-semibold">
                          Create Playlist
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>

            </section>
      </div>

      {/* Creation Modal (Moved outside overflow-hidden to fix clipping) */}
      {showCreate && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 pointer-events-auto animate-fade-in" onClick={(e) => { if (e.target === e.currentTarget) setShowCreate(false) }}>
          <div className="relative w-full max-w-md overflow-hidden rounded-2xl bg-zinc-900 border border-white/10 shadow-2xl flex flex-col animate-in fade-in zoom-in-95 duration-200">
            <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(16,185,129,0.15),_transparent_80%)] pointer-events-none" />

            <div className="relative px-6 py-5 border-b border-white/5 flex justify-between items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <h3 className="text-lg font-semibold tracking-tight text-white">
                  Create {activeTab === 'server' ? 'Server' : 'Personal'} Playlist
                </h3>
                <p className="text-xs text-zinc-400">
                  {activeTab === 'server'
                    ? "Bound to the selected server. DJs/Admins only."
                    : "Bound to your account. Only you can view or edit."}
                </p>
              </div>
              <button onClick={() => setShowCreate(false)} className="p-1.5 rounded-lg hover:bg-white/10 text-zinc-400 hover:text-white transition shrink-0">
                <Icon name="x" className="w-4 h-4" />
              </button>
            </div>

            <div className="relative p-6">
              <form onSubmit={createPlaylist} className="space-y-5">
                <div>
                  <label className="block text-xs font-medium text-zinc-400 uppercase tracking-wider mb-2">Playlist Name</label>
                  <input
                    type="text"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="E.g., Chill Vibes, Workout Mix..."
                    className="w-full px-4 py-3 bg-black/40 border border-white/10 rounded-xl text-white placeholder-zinc-600 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 transition text-sm"
                    autoFocus
                    disabled={importing}
                  />
                  {isPlaylistImportUrl(newName) && (
                    <p className="mt-2 text-xs text-emerald-400 font-medium">
                      Playlist link detected — submitting will import tracks from this playlist instead of creating an empty one.
                    </p>
                  )}
                </div>
                <div className="flex gap-2.5 justify-end pt-2">
                  <button type="button" disabled={importing} onClick={() => setShowCreate(false)} className="px-5 py-2.5 bg-white/5 hover:bg-white/10 text-white rounded-xl text-sm font-medium transition disabled:opacity-50">
                    Cancel
                  </button>
                  <button type="submit" disabled={!newName.trim() || importing} className="px-5 py-2.5 bg-emerald-500 hover:bg-emerald-400 text-emerald-950 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl text-sm font-semibold transition shadow-lg shadow-emerald-500/20 flex items-center gap-2">
                    {importing ? (
                      <>
                        <Icon name="loader" className="w-4 h-4 animate-spin" />
                        Importing...
                      </>
                    ) : isPlaylistImportUrl(newName) ? 'Import Playlist' : 'Create Playlist'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* Import Modal */}
      {showImportModal && (
        <div
          className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 pointer-events-auto animate-fade-in"
          onClick={(e) => { if (e.target === e.currentTarget && !importing) closeImportModal() }}
          onPaste={handleImportPaste}
        >
          <div
            className={`relative w-full max-w-md overflow-hidden rounded-2xl bg-zinc-900 border shadow-2xl flex flex-col animate-in fade-in zoom-in-95 duration-200 transition-colors ${
              isDraggingImage ? 'border-emerald-400/70' : 'border-white/10'
            }`}
            onDragOver={(e) => { e.preventDefault(); if (!importing) setIsDraggingImage(true); }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setIsDraggingImage(false);
              }
            }}
            onDrop={handleImportDrop}
          >
            <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(16,185,129,0.15),_transparent_80%)] pointer-events-none" />

            <div className="relative px-6 py-5 border-b border-white/5 flex justify-between items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <h3 className="text-lg font-semibold tracking-tight text-white [overflow-wrap:anywhere]">
                  {selectedPlaylist ? `Import into ${selectedPlaylist.name}` : 'Import Playlist'}
                </h3>
                <p className="text-xs text-zinc-400">
                  Paste a Spotify, YouTube, or YT Music link — or <span className="text-zinc-200 font-medium">Ctrl+V</span> a screenshot of songs.
                </p>
              </div>
              <button disabled={importing} onClick={closeImportModal} className="p-1.5 rounded-lg hover:bg-white/10 text-zinc-400 hover:text-white transition shrink-0 disabled:opacity-50">
                <Icon name="x" className="w-4 h-4" />
              </button>
            </div>

            <div className="relative p-6">
              <form onSubmit={importPlaylist} className="space-y-4">
                <input
                  ref={importFileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/bmp,image/gif"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) attachImportImage(file);
                  }}
                />

                {!importImage ? (
                  <div>
                    <label className="block text-xs font-medium text-zinc-400 uppercase tracking-wider mb-2">
                      {selectedPlaylist ? 'Track, Playlist Link, or Screenshot' : 'Playlist Link or Screenshot'}
                    </label>
                    <div className="relative flex items-center">
                      <input
                        type="text"
                        value={importUrl}
                        onChange={(e) => {
                          setImportUrl(e.target.value);
                          if (importError) setImportError(null);
                        }}
                        onPaste={handleImportPaste}
                        placeholder={
                          selectedPlaylist
                            ? 'Paste a link or Ctrl+V a screenshot...'
                            : 'Paste a playlist link or Ctrl+V a screenshot...'
                        }
                        className="w-full pl-4 pr-11 py-3 bg-black/40 border border-white/10 rounded-xl text-white placeholder-zinc-600 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 transition text-sm"
                        autoFocus
                        disabled={importing}
                      />
                      <button
                        type="button"
                        disabled={importing}
                        onClick={() => importFileInputRef.current?.click()}
                        title="Upload a screenshot image (or press Ctrl+V)"
                        aria-label="Upload a screenshot image"
                        className="absolute right-2 p-1.5 rounded-lg text-zinc-400 hover:text-emerald-400 hover:bg-white/10 transition disabled:opacity-50"
                      >
                        <Icon name="image" className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {!selectedPlaylist && (
                      <div>
                        <label className="block text-xs font-medium text-zinc-400 uppercase tracking-wider mb-2">
                          Playlist Name <span className="text-zinc-500 normal-case">(optional)</span>
                        </label>
                        <input
                          type="text"
                          value={importPlaylistName}
                          onChange={(e) => setImportPlaylistName(e.target.value)}
                          placeholder="Screenshot Import"
                          className="w-full px-4 py-2.5 bg-black/40 border border-white/10 rounded-xl text-white placeholder-zinc-600 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 transition text-sm"
                          disabled={importing}
                        />
                      </div>
                    )}
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <label className="block text-xs font-medium text-emerald-400 uppercase tracking-wider">
                          Screenshot Ready for OCR
                        </label>
                        <button
                          type="button"
                          disabled={importing}
                          onClick={clearImportImage}
                          className="text-xs text-zinc-400 hover:text-white transition disabled:opacity-50"
                        >
                          Remove
                        </button>
                      </div>
                      <div className="relative rounded-xl border border-emerald-500/30 bg-black/50 p-2 overflow-hidden">
                        {importImagePreview && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={importImagePreview}
                            alt="Pasted screenshot preview"
                            className="w-full max-h-48 object-contain rounded-lg bg-zinc-950/60"
                          />
                        )}
                        <div className="mt-2 flex items-center justify-between gap-2 px-1 text-[11px] text-zinc-400">
                          <span className="truncate">{importImage.name || 'Pasted screenshot'} • {formatFileSize(importImage.size)}</span>
                          <span className="shrink-0 text-zinc-500">Ctrl+V to replace</span>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {importError && (
                  <div className="rounded-xl border border-red-500/20 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200 leading-relaxed">
                    {importError}
                  </div>
                )}

                <div className="flex gap-2.5 justify-end pt-2">
                  <button type="button" disabled={importing} onClick={closeImportModal} className="px-5 py-2.5 bg-white/5 hover:bg-white/10 text-white rounded-xl text-sm font-medium transition disabled:opacity-50">
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={(!importUrl.trim() && !importImage) || importing}
                    className="px-5 py-2.5 bg-emerald-500 hover:bg-emerald-400 text-emerald-950 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl text-sm font-semibold transition shadow-lg shadow-emerald-500/20 flex items-center gap-2"
                  >
                    {importing ? (
                      <>
                        <Icon name="loader" className="w-4 h-4 animate-spin" />
                        {importImage ? 'Scanning & Importing...' : 'Importing...'}
                      </>
                    ) : importImage ? (
                      'Scan & Import'
                    ) : selectedPlaylist ? (
                      'Import'
                    ) : (
                      'Import Playlist'
                    )}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {showDeleteModal && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 pointer-events-auto animate-fade-in" onClick={(e) => { if (e.target === e.currentTarget) setShowDeleteModal(false) }}>
          <div className="relative w-full max-w-md overflow-hidden rounded-2xl bg-zinc-900 border border-white/10 shadow-2xl flex flex-col animate-in fade-in zoom-in-95 duration-200">
            <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(239,68,68,0.15),_transparent_80%)] pointer-events-none" />

            <div className="relative px-6 py-5 border-b border-white/5 flex justify-between items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <h3 className="text-lg font-semibold tracking-tight text-white">Delete Playlist</h3>
                <p className="text-xs text-zinc-400 [overflow-wrap:anywhere]">
                  Are you sure you want to delete &quot;{selectedPlaylist?.name}&quot;?
                </p>
              </div>
              <button onClick={() => setShowDeleteModal(false)} className="p-1.5 rounded-lg hover:bg-white/10 text-zinc-400 hover:text-white transition shrink-0">
                <Icon name="x" className="w-4 h-4" />
              </button>
            </div>

            <div className="relative p-6">
              <p className="text-zinc-300 text-sm mb-5 leading-relaxed">
                This action cannot be undone. All tracks in this playlist will be removed from your collection.
              </p>
              <div className="flex gap-2.5 justify-end pt-2">
                <button type="button" onClick={() => setShowDeleteModal(false)} className="px-5 py-2.5 bg-white/5 hover:bg-white/10 text-white rounded-xl text-sm font-medium transition">
                  Cancel
                </button>
                <button type="button" onClick={executeDeletePlaylist} className="px-5 py-2.5 bg-red-500 hover:bg-red-400 text-red-950 rounded-xl text-sm font-semibold transition shadow-lg shadow-red-500/20">
                  Delete Playlist
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function PlaylistsPage() {
  return (
    <Suspense fallback={null}>
      <PlaylistsContent />
    </Suspense>
  );
}
