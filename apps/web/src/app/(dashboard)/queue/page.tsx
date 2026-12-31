'use client';

import { useEffect, useState } from 'react';
import Image from 'next/image';
import { api, ApiError } from '@/lib/api';
import type { PlayerTrack, PlaylistSummary } from '@/lib/types';
import { Icon } from '@/components/icons';
import { toast } from 'sonner';
import { usePlayer } from '@/context/PlayerContext';
import { useGuilds } from '@/context/GuildContext';
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

function getTitle(t: PlayerTrack | null | undefined) {
  return t?.title || t?.track_title || 'Unknown Track';
}

function getAuthor(t: PlayerTrack | null | undefined) {
  return t?.author || t?.track_author || 'Unknown Artist';
}

function getTrackUrl(t: PlayerTrack | null | undefined) {
  return t?.track_url || t?.url || t?.identifier || t?.track_identifier || 'unknown';
}

function getTrackIdentifier(t: PlayerTrack | null | undefined) {
  return t?.identifier || t?.track_identifier || null;
}

function getArtworkUrl(t: PlayerTrack | null | undefined) {
  return t?.artwork_url || t?.artworkUrl || null;
}

function getQueueItemId(t: PlayerTrack, index: number) {
  return t.queue_id || `${getTrackUrl(t)}-${t.duration_ms || t.duration || 0}-${index}`;
}

function getErrorMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return fallback;
}

function SortableQueueItem({
  item,
  itemId,
  index,
  onRemove,
  onPlayNow,
  onAddFavorite,
  onAddPlaylist
}: {
  item: PlayerTrack,
  itemId: string,
  index: number,
  onRemove: () => void,
  onPlayNow: () => void,
  onAddFavorite: () => void,
  onAddPlaylist: () => void
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: itemId });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 10 : 1,
    opacity: isDragging ? 0.8 : 1,
  };

  return (
    <div ref={setNodeRef} style={style} className={`group flex items-center gap-4 p-2 rounded hover:bg-zinc-800/50 transition ${isDragging ? 'bg-zinc-800/80 shadow-lg ring-1 ring-white/10' : ''}`}>
      <div {...attributes} {...listeners} className="cursor-grab active:cursor-grabbing hover:text-white text-zinc-500 w-6 flex justify-center shrink-0">
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="9" cy="5" r="1" />
          <circle cx="9" cy="12" r="1" />
          <circle cx="9" cy="19" r="1" />
          <circle cx="15" cy="5" r="1" />
          <circle cx="15" cy="12" r="1" />
          <circle cx="15" cy="19" r="1" />
        </svg>
      </div>
      <span className="w-6 text-right text-zinc-500 text-sm font-medium shrink-0">{index + 1}</span>
      <div className="relative h-10 w-10 overflow-hidden rounded bg-zinc-800 shrink-0">
        {getArtworkUrl(item) ? (
          <Image src={getArtworkUrl(item) || ''} alt="Artwork" fill className="object-cover" unoptimized />
        ) : (
          <div className="flex h-full items-center justify-center text-zinc-500"><Icon name="music" className="h-4 w-4" /></div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <h3 className="font-semibold text-zinc-200 text-sm truncate">{getTitle(item)}</h3>
        <p className="text-xs text-zinc-400 truncate">{getAuthor(item)}</p>
      </div>
      <div className="flex items-center gap-1 md:gap-2 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
        <button onClick={onAddFavorite} className="p-2 text-zinc-400 hover:text-emerald-400 transition rounded-full hover:bg-white/10" title="Add to Favorites">
          <Icon name="star" className="h-4 w-4" />
        </button>
        <button onClick={onAddPlaylist} className="p-2 text-zinc-400 hover:text-amber-400 transition rounded-full hover:bg-white/10" title="Add to Playlist">
          <Icon name="plus" className="h-4 w-4" />
        </button>
        <button onClick={onPlayNow} className="p-2 text-zinc-400 hover:text-white transition rounded-full hover:bg-white/10" title="Play Now">
          <Icon name="play" className="h-4 w-4" />
        </button>
        <button onClick={onRemove} className="p-2 text-zinc-400 hover:text-red-400 transition rounded-full hover:bg-white/10" title="Remove from Queue">
          <Icon name="x" className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

export default function QueuePage() {
  const { state, sendCommand, connectionError } = usePlayer();
  const { guilds, selectedGuild } = useGuilds();
  const activeGuildDbId = guilds.find((g) => g.guild?.discord_guild_id === selectedGuild)?.guild_id ?? null;
  const queue = Array.isArray(state?.queue) ? state.queue : [];

  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const [showPlaylistMenu, setShowPlaylistMenu] = useState(false);
  const [targetTrack, setTargetTrack] = useState<PlayerTrack | null>(null);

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
    };
  }, [activeGuildDbId, showPlaylistMenu]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const handleDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const from = queue.findIndex((item, i) => getQueueItemId(item, i) === active.id);
    const to = queue.findIndex((item, i) => getQueueItemId(item, i) === over.id);
    if (from === -1 || to === -1) return;

    if (!(await sendCommand('move', {
      from, to,
      queue_id: queue[from].queue_id ?? undefined,
      target_queue_id: queue[to].queue_id ?? undefined,
    }))) {
      toast.error(connectionError || 'The queue move was rejected.');
    }
  };

  const handleRemove = async (index: number) => {
    if (!(await sendCommand('remove', { index, queue_id: queue[index].queue_id ?? undefined }))) {
      toast.error(connectionError || 'The queue item could not be removed.');
    }
  };

  const handlePlayNow = async (index: number) => {
    if (!(await sendCommand('jump', { index, queue_id: queue[index].queue_id ?? undefined }))) {
      toast.error(connectionError || 'The selected queue item could not be played.');
    }
  };

  const handleAddFavorite = async (track: PlayerTrack) => {
    try {
      await api.post('/favorites', {
        track_title: getTitle(track),
        track_author: getAuthor(track),
        track_url: getTrackUrl(track),
        track_identifier: getTrackIdentifier(track),
        duration_ms: track.duration_ms || track.duration || 0,
        source: track.source || 'unknown',
        artwork_url: getArtworkUrl(track),
      });
      toast.success('Added to Favorites');
    } catch (error: unknown) {
      if (error instanceof ApiError && (error.status === 409 || error.status === 400)) {
        toast.info('Already in Favorites');
      } else {
        toast.error(getErrorMessage(error, 'Failed to add to favorites'));
      }
    }
  };

  const openPlaylistMenu = (track: PlayerTrack) => {
    setTargetTrack(track);
    setShowPlaylistMenu(true);
  };

  const handleAddPlaylist = async (playlistId: number) => {
    if (!targetTrack) return;
    try {
      await api.post(`/playlists/${playlistId}/tracks`, {
        track_title: getTitle(targetTrack),
        track_author: getAuthor(targetTrack),
        track_url: getTrackUrl(targetTrack),
        track_identifier: getTrackIdentifier(targetTrack),
        duration_ms: targetTrack.duration_ms || targetTrack.duration || 0,
        source: targetTrack.source || 'unknown',
        artwork_url: getArtworkUrl(targetTrack),
      });
      setShowPlaylistMenu(false);
      toast.success('Added to Playlist');
    } catch (error: unknown) {
      if (error instanceof ApiError && (error.status === 409 || error.status === 400)) {
        toast.info('Already in Playlist');
      } else {
        toast.error(getErrorMessage(error, 'Failed to add to playlist'));
      }
    }
  };

  const handleClearQueue = async () => {
    if (await sendCommand('clear')) {
      toast.success('Queue cleared');
    } else {
      toast.error(connectionError || 'The queue could not be cleared.');
    }
  };

  const track = state?.current_track;

  return (
    <div className="space-y-6 animate-slide-up relative pb-20">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold text-zinc-100 tracking-tight">Queue</h1>
        {queue.length > 0 && (
          <button
            onClick={() => void handleClearQueue()}
            className="text-xs font-semibold text-red-400 hover:text-red-300 bg-red-400/10 hover:bg-red-400/20 px-3 py-1.5 rounded transition flex items-center gap-1.5"
          >
            <Icon name="trash" className="w-3.5 h-3.5" />
            Clear
          </button>
        )}
      </div>

      {!track && queue.length === 0 ? (
        <div className="glass-card p-16 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-zinc-800 text-zinc-400">
            <Icon name="queue" className="h-8 w-8" />
          </div>
          <h2 className="text-xl font-semibold text-zinc-300">Queue is empty</h2>
          <p className="text-zinc-500 mt-2">Add some music to start the party.</p>
        </div>
      ) : (
        <div className="space-y-4">
          {track && (
            <div className="glass-card p-4 ring-1 ring-amber-500/20 bg-amber-500/5 relative group">
              <p className="text-xs font-semibold uppercase tracking-wider text-emerald-400 mb-2">Now Playing</p>
              <div className="flex items-center gap-4">
                <div className="relative h-14 w-14 overflow-hidden rounded bg-zinc-800 shrink-0">
                  {track.artwork_url ? (
                    <Image src={track.artwork_url} alt="Artwork" fill className="object-cover" unoptimized />
                  ) : (
                    <div className="flex h-full items-center justify-center text-zinc-500"><Icon name="music" className="h-6 w-6" /></div>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <h3 className="font-semibold text-zinc-100">{getTitle(track)}</h3>
                  <p className="text-sm text-zinc-400">{getAuthor(track)}</p>
                </div>
                <div className="flex items-center gap-1 md:gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                  <button onClick={() => handleAddFavorite(track)} className="p-2 text-zinc-400 hover:text-emerald-400 transition rounded-full hover:bg-white/10" title="Add to Favorites">
                    <Icon name="star" className="h-4 w-4" />
                  </button>
                  <button onClick={() => openPlaylistMenu(track)} className="p-2 text-zinc-400 hover:text-amber-400 transition rounded-full hover:bg-white/10" title="Add to Playlist">
                    <Icon name="plus" className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {queue.length > 0 && (
            <div className="glass-card p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-4">{queue.length} Tracks in Queue</p>

              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                <SortableContext items={queue.map(getQueueItemId)} strategy={verticalListSortingStrategy}>
                  <div className="space-y-2">
                    {queue.map((item, index) => (
                      <SortableQueueItem
                        key={getQueueItemId(item, index)}
                        itemId={getQueueItemId(item, index)}
                        index={index}
                        item={item}
                        onRemove={() => handleRemove(index)}
                        onPlayNow={() => handlePlayNow(index)}
                        onAddFavorite={() => handleAddFavorite(item)}
                        onAddPlaylist={() => openPlaylistMenu(item)}
                      />
                    ))}
                  </div>
                </SortableContext>
              </DndContext>
            </div>
          )}
        </div>
      )}

      {showPlaylistMenu && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 pointer-events-auto animate-fade-in" onClick={(e) => { if (e.target === e.currentTarget) setShowPlaylistMenu(false) }}>
          <div className="relative w-full max-w-md overflow-hidden rounded-2xl bg-zinc-900 border border-white/10 shadow-2xl flex flex-col animate-in fade-in zoom-in-95 duration-200">
            <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(245,158,11,0.15),_transparent_80%)] pointer-events-none" />

            <div className="relative px-6 py-5 border-b border-white/5 flex justify-between items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <h3 className="text-lg font-semibold tracking-tight text-white">Add to Playlist</h3>
                <p className="text-xs text-zinc-400 truncate">Select a destination for &quot;{targetTrack ? getTitle(targetTrack) : 'Track'}&quot;</p>
              </div>
              <button onClick={() => setShowPlaylistMenu(false)} className="p-1.5 rounded-lg hover:bg-white/10 text-zinc-400 hover:text-white transition shrink-0">
                <Icon name="x" className="w-4 h-4" />
              </button>
            </div>

            <div className="relative p-2 h-[300px] overflow-y-auto">
              {playlists.length === 0 ? (
                <div className="p-8 text-center flex flex-col items-center">
                  <div className="w-12 h-12 rounded-full bg-white/5 flex items-center justify-center mb-3">
                    <Icon name="disc" className="w-6 h-6 text-zinc-500" />
                  </div>
                  <p className="text-zinc-300 font-semibold">No playlists found</p>
                  <p className="text-xs text-zinc-500 mt-1">Create one in the Playlists tab</p>
                </div>
              ) : (
                <div className="space-y-1 p-2">
                  {playlists.map((playlist) => (
                    <button
                      key={playlist.id}
                      onClick={() => handleAddPlaylist(playlist.id)}
                      className="w-full flex items-center gap-4 p-3 rounded-xl hover:bg-white/5 transition group text-left"
                    >
                      <div className="w-10 h-10 rounded-lg bg-black/40 flex items-center justify-center group-hover:bg-amber-500/20 group-hover:text-amber-400 text-zinc-500 transition shadow-inner">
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
        </div>
      )}
    </div>
  );
}
