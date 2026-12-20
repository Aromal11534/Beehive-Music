'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { api, ApiError } from '@/lib/api';
import { fetchCached, getCached, setCached } from '@/lib/cache';
import type { FavoriteTrack } from '@/lib/types';
import { Icon } from '@/components/icons';
import { useGuilds } from '@/context/GuildContext';
import { FallbackImage } from '@/components/FallbackImage';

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

export default function FavoritesPage() {
  const [favorites, setFavorites] = useState<FavoriteTrack[]>(() => getCached<FavoriteTrack[]>('/favorites') ?? []);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(() => !getCached<FavoriteTrack[]>('/favorites'));
  const { selectedGuild } = useGuilds();
  const [feedbackId, setFeedbackId] = useState<string | null>(null);

  const loadFavorites = async (force = false) => {
    if (!getCached<FavoriteTrack[]>('/favorites')) setIsLoading(true);
    setLoadError(null);
    try {
      const data = await fetchCached<FavoriteTrack[]>('/favorites', { force });
      setFavorites(Array.isArray(data) ? data : []);
    } catch (error: unknown) {
      setLoadError(getErrorMessage(error, 'Failed to load favorites.'));
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const cached = getCached<FavoriteTrack[]>('/favorites');
    void fetchCached<FavoriteTrack[]>('/favorites').then((data) => {
      if (!cancelled) setFavorites(Array.isArray(data) ? data : []);
    }).catch((error: unknown) => {
      if (!cancelled && !cached) setLoadError(getErrorMessage(error, 'Failed to load favorites.'));
    }).finally(() => {
      if (!cancelled) setIsLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  const [shuffleEnabled, setShuffleEnabled] = useState(true);
  const [showDropdown, setShowDropdown] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [importUrl, setImportUrl] = useState('');
  const [importing, setImporting] = useState(false);

  const importFavorites = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = importUrl.trim();
    if (!cleanUrl) return;
    setImporting(true);
    
    try {
      const response = await api.post<FavoriteTrack[]>('/favorites/import', { url: cleanUrl });
      setFavorites(response);
      setCached('/favorites', response);
      setImportUrl('');
      setShowImportModal(false);
      toast.success('Imported tracks to favorites');
    } catch (error: unknown) {
      toast.error(getErrorMessage(error, 'Failed to import tracks to favorites.'));
    } finally {
      setImporting(false);
    }
  };

  const removeFavorite = async (id: number, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await api.delete(`/favorites/${id}`);
      setFavorites(prev => {
        const next = prev.filter(f => f.id !== id);
        setCached('/favorites', next);
        return next;
      });
      toast.success('Removed from favorites');
    } catch (error: unknown) {
      toast.error(getErrorMessage(error, 'Failed to remove track.'));
    }
  };

  const formatDuration = (ms: number) => {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    return `${m}:${(s % 60).toString().padStart(2, '0')}`;
  };

  const handlePlay = async (track: FavoriteTrack, action: 'play' | 'queue' | 'play-from', trackIndex?: number) => {
    if (!selectedGuild) {
      toast.error('Please select a server first.');
      return;
    }
    try {
      if (action !== 'play-from' || trackIndex === undefined) {
        await api.post('/player/play', {
          guild_id: selectedGuild,
          track: {
            title: track.track_title,
            author: track.track_author || 'Unknown Artist',
            url: track.track_url,
            identifier: track.track_identifier || undefined,
            duration: track.duration_ms || 0,
            artwork_url: track.artwork_url,
            source: track.source || 'unknown',
          },
          action: action === 'queue' ? 'queue' : 'play',
        });
      } else {
        let tracksToSend: FavoriteTrack[];
        if (shuffleEnabled) {
          const otherTracks = favorites.filter((_, idx) => idx !== trackIndex);
          tracksToSend = [track, ...shuffleArray(otherTracks)];
        } else {
          tracksToSend = favorites.slice(trackIndex);
        }

        const mappedTracks = tracksToSend.map((t) => ({
          title: t.track_title,
          author: t.track_author || 'Unknown Artist',
          url: t.track_url,
          identifier: t.track_identifier || undefined,
          duration: t.duration_ms || 0,
          artwork_url: t.artwork_url,
          source: t.source || 'unknown',
        }));

        await api.post('/player/play', {
          guild_id: selectedGuild,
          tracks: mappedTracks,
          action: 'play',
        });
      }
      setFeedbackId(`${track.id}-${action}`);
      setTimeout(() => setFeedbackId(null), 2000);
      toast.success(
        action === 'play'
          ? 'Playing track'
          : action === 'play-from'
            ? 'Playing favorites from here'
            : 'Added to queue'
      );
    } catch (error: unknown) {
      toast.error(getErrorMessage(error, 'Failed to play track.'));
    }
  };

  const handlePlayFavorites = async (actionType: 'play' | 'queue') => {
    if (!selectedGuild) {
      toast.error('Please select a server first.');
      return;
    }
    if (favorites.length === 0) {
      toast.error('Your favorites list is empty.');
      return;
    }
    
    const tracksToSend = shuffleEnabled ? shuffleArray(favorites) : [...favorites];
    
    const mappedTracks = tracksToSend.map(t => ({
      title: t.track_title,
      author: t.track_author || 'Unknown Artist',
      url: t.track_url,
      identifier: t.track_identifier || undefined,
      duration: t.duration_ms || 0,
      artwork_url: t.artwork_url,
      source: t.source || 'unknown',
    }));
    
    try {
      await api.post('/player/play', {
        guild_id: selectedGuild,
        tracks: mappedTracks,
        action: actionType,
      });
      toast.success(actionType === 'play' ? 'Playing favorites' : 'Added favorites to queue');
    } catch (error: unknown) {
      toast.error(getErrorMessage(error, 'Failed to play favorites.'));
    }
  };

  return (
    <div className="absolute top-2 bottom-2 left-2 right-2 flex justify-center pointer-events-none animate-fade-in">
      <div className="w-full h-full pointer-events-auto text-white flex min-h-0 flex-1 flex-col gap-2">
            <section className="min-h-0 flex-1 overflow-y-auto rounded-lg bg-[#121212]">
              
              {/* Main Content Area */}
              <div className="p-4 md:p-6 pb-24 md:pb-32 lg:pb-32">
                {favorites.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-4 mb-5 pb-4 border-b border-white/5">
                    <span className="text-xs font-medium text-zinc-400 tabular-nums">
                      {favorites.length} {favorites.length === 1 ? 'track' : 'tracks'}
                    </span>
                    <div className="flex items-center gap-3 shrink-0">
                      <button
                        onClick={() => handlePlayFavorites('play')}
                        className="w-10 h-10 bg-amber-500 text-black rounded-full flex items-center justify-center hover:scale-105 hover:bg-amber-400 transition-transform shadow-lg shrink-0"
                        title="Play"
                      >
                        <Icon name="play" className="w-4 h-4 fill-black ml-0.5" />
                      </button>
                      <button
                        onClick={() => setShuffleEnabled(!shuffleEnabled)}
                        className={`p-2 transition-all shrink-0 ${shuffleEnabled ? 'text-amber-500 hover:text-amber-400 hover:scale-105' : 'text-zinc-500 hover:text-zinc-400 hover:scale-105'}`}
                        title={shuffleEnabled ? 'Disable Shuffle' : 'Enable Shuffle'}
                      >
                        <Icon name="shuffle" className="w-5 h-5" />
                      </button>

                      <div className="relative">
                        <button
                          onClick={() => setShowDropdown(!showDropdown)}
                          className="p-2 text-zinc-400 hover:text-white transition-colors shrink-0"
                          title="More options"
                        >
                          <Icon name="more-horizontal" className="w-5 h-5" />
                        </button>

                        {showDropdown && (
                          <>
                            <div className="fixed inset-0 z-40" onClick={() => setShowDropdown(false)} />
                            <div className="absolute top-full right-0 mt-2 w-48 bg-zinc-900 border border-white/10 rounded-2xl shadow-2xl z-50 overflow-hidden animate-in fade-in zoom-in-95 duration-200">
                              <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(251,191,36,0.15),_transparent_80%)] pointer-events-none" />
                              <div className="relative p-1">
                                <button
                                  onClick={() => { handlePlayFavorites('queue'); setShowDropdown(false); }}
                                  className="w-full px-4 py-3 text-left text-sm text-zinc-200 hover:bg-white/5 rounded-xl flex items-center gap-3 transition-colors font-semibold"
                                >
                                  <Icon name="list-plus" className="w-4 h-4 text-amber-400" />
                                  Add to queue
                                </button>
                                <button
                                  onClick={() => { setShowImportModal(true); setShowDropdown(false); }}
                                  className="w-full px-4 py-3 text-left text-sm text-zinc-200 hover:bg-white/5 rounded-xl flex items-center gap-3 transition-colors font-semibold"
                                >
                                  <Icon name="plus" className="w-4 h-4 text-amber-400" />
                                  Import Tracks
                                </button>
                              </div>
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                <div className="space-y-2">
                  {isLoading ? (
                    <div className="flex min-h-[300px] items-center justify-center text-zinc-400">
                      <Icon name="loader" className="mr-2 h-5 w-5 animate-spin" /> Loading favorites...
                    </div>
                  ) : loadError ? (
                    <div className="flex min-h-[300px] flex-col items-center justify-center gap-4 rounded-2xl border border-red-500/20 bg-red-500/5 px-6 text-center">
                      <p className="text-sm text-red-300">{loadError}</p>
                      <button onClick={() => void loadFavorites()} className="rounded-full bg-white/10 px-4 py-2 text-sm font-semibold text-white transition hover:bg-white/15">Try again</button>
                    </div>
                  ) : favorites.length > 0 ? (
                    favorites.map((t, i) => (
                      <div key={t.id} className="flex items-center gap-4 p-3 rounded-xl hover:bg-white/5 transition group">
                        <span className="w-6 text-center text-sm font-medium text-zinc-500 group-hover:text-white">{i + 1}</span>
                          <div className="w-12 h-12 rounded bg-zinc-800 shrink-0 overflow-hidden relative">
                            <FallbackImage src={t.artwork_url} className="object-cover" sizes="48px" />
                          </div>
                        <div className="flex-1 min-w-0 pr-4">
                          <p className="text-sm font-semibold text-white truncate group-hover:text-amber-400 transition">{t.track_title}</p>
                          <p className="text-xs text-zinc-400 truncate mt-0.5">{t.track_author || 'Unknown Artist'}</p>
                        </div>
                        
                        <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                          <button onClick={() => handlePlay(t, 'play')} className="p-2 rounded-full hover:bg-amber-500 hover:text-amber-950 text-zinc-300 transition" title="Play Now">
                            {feedbackId === `${t.id}-play` ? <Icon name="check-circle" className="w-4 h-4" /> : <Icon name="play" className="w-4 h-4" />}
                          </button>
                          <button onClick={() => handlePlay(t, 'play-from', i)} className="p-2 rounded-full hover:bg-amber-500/20 hover:text-amber-300 text-zinc-300 transition" title="Play From Here">
                            {feedbackId === `${t.id}-play-from` ? <Icon name="check-circle" className="w-4 h-4 text-amber-400" /> : <Icon name="list-play" className="w-4 h-4" />}
                          </button>
                          <button onClick={() => handlePlay(t, 'queue')} className="p-2 rounded-full hover:bg-white/10 text-zinc-300 transition" title="Add to Queue">
                            {feedbackId === `${t.id}-queue` ? <Icon name="check-circle" className="w-4 h-4 text-amber-400" /> : <Icon name="list-plus" className="w-4 h-4" />}
                          </button>
                          <button onClick={(e) => removeFavorite(t.id, e)} className="p-2 rounded-full hover:bg-red-500/20 hover:text-red-400 text-zinc-500 transition" title="Remove from Favorites">
                            <Icon name="x" className="w-4 h-4" />
                          </button>
                        </div>
                        
                        <div className="text-xs text-zinc-500 font-medium tabular-nums w-12 text-right">
                          {t.duration_ms ? formatDuration(t.duration_ms) : '--:--'}
                        </div>
                      </div>
                    ))
                  ) : (
                    <div className="flex flex-col items-center justify-center py-20 rounded-2xl border border-dashed border-white/10 bg-white/5 h-full min-h-[300px]">
                      <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-zinc-800 text-amber-500/50">
                        <Icon name="star" className="h-8 w-8" />
                      </div>
                      <h2 className="text-xl font-semibold text-zinc-300">No Favorites</h2>
                      <p className="text-zinc-500 mt-2">Add songs to your favorites while listening.</p>
                    </div>
                  )}
                </div>
              </div>
            </section>
      </div>

      {/* Import Modal */}
      {showImportModal && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 pointer-events-auto animate-fade-in" onClick={(e) => { if (e.target === e.currentTarget && !importing) setShowImportModal(false) }}>
          <div className="relative w-full max-w-md overflow-hidden rounded-2xl bg-zinc-900 border border-white/10 shadow-2xl flex flex-col animate-in fade-in zoom-in-95 duration-200">
            <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(251,191,36,0.15),_transparent_80%)] pointer-events-none" />
            
            <div className="relative px-6 py-5 border-b border-white/5 flex justify-between items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <h3 className="text-lg font-semibold tracking-tight text-white">Import to Favorites</h3>
                <p className="text-xs text-zinc-400">
                  Paste a Spotify, YouTube, or YouTube Music link.
                </p>
              </div>
              <button disabled={importing} onClick={() => setShowImportModal(false)} className="p-1.5 rounded-lg hover:bg-white/10 text-zinc-400 hover:text-white transition shrink-0 disabled:opacity-50">
                <Icon name="x" className="w-4 h-4" />
              </button>
            </div>
            
            <div className="relative p-6">
              <form onSubmit={importFavorites} className="space-y-5">
                <div>
                  <label className="block text-xs font-medium text-zinc-400 uppercase tracking-wider mb-2">Playlist Link</label>
                  <input
                    type="text"
                    value={importUrl}
                    onChange={(e) => setImportUrl(e.target.value)}
                    placeholder="https://youtube.com/playlist?list=... or https://open.spotify.com/playlist/..."
                    className="w-full px-4 py-3 bg-black/40 border border-white/10 rounded-xl text-white placeholder-zinc-600 focus:outline-none focus:ring-2 focus:ring-amber-500/50 transition text-sm"
                    autoFocus
                    disabled={importing}
                  />
                </div>
                <div className="flex gap-2.5 justify-end pt-2">
                  <button type="button" disabled={importing} onClick={() => setShowImportModal(false)} className="px-5 py-2.5 bg-white/5 hover:bg-white/10 text-white rounded-xl text-sm font-medium transition disabled:opacity-50">
                    Cancel
                  </button>
                  <button type="submit" disabled={!importUrl.trim() || importing} className="px-5 py-2.5 bg-amber-500 hover:bg-amber-400 text-amber-950 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl text-sm font-semibold transition shadow-lg shadow-amber-500/20 flex items-center gap-2">
                    {importing ? (
                      <>
                        <Icon name="loader" className="w-4 h-4 animate-spin" />
                        Importing...
                      </>
                    ) : 'Import Tracks'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
