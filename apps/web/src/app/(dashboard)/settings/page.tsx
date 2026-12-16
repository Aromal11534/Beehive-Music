'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { Icon } from '@/components/icons';

interface ClearDataResponse {
  message?: string;
  deleted_counts?: {
    playlists?: number;
    playlist_tracks?: number;
    favorites?: number;
    play_history?: number;
  };
}

export default function SettingsPage() {
  const [confirming, setConfirming] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const handleClearUserData = async () => {
    setIsClearing(true);
    setStatusMessage(null);
    try {
      const res = await api.post<ClearDataResponse>('/users/me/clear-data');
      const counts = res.deleted_counts;
      const summary = counts
        ? ` Cleared ${counts.playlists ?? 0} playlist(s), ${counts.favorites ?? 0} favorite(s), and ${counts.play_history ?? 0} history item(s).`
        : '';
      setStatusMessage({
        type: 'success',
        text: `${res.message || 'User data cleared.'}${summary}`,
      });
      setConfirming(false);
    } catch (err: unknown) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to clear user data.',
      });
    } finally {
      setIsClearing(false);
    }
  };

  return (
    <div className="space-y-6 animate-slide-up max-w-2xl">
      <div>
        <h1 className="text-2xl font-semibold text-zinc-100 tracking-tight">Settings</h1>
        <p className="text-sm text-zinc-500 mt-1">Manage your personal Beehive data.</p>
      </div>

      {statusMessage ? (
        <div
          className={`rounded-xl border px-4 py-3 text-sm ${
            statusMessage.type === 'success'
              ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-200'
              : 'border-red-500/20 bg-red-500/10 text-red-200'
          }`}
        >
          {statusMessage.text}
        </div>
      ) : null}

      <div className="glass-card p-6 border border-red-500/20 bg-red-500/5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-500/10 text-red-400">
            <Icon name="trash" className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold text-zinc-100">Clear All User Data</h2>
            <p className="mt-1.5 text-sm text-zinc-400 leading-relaxed">
              Permanently remove your saved music memory while keeping your account intact.
            </p>
            <ul className="mt-4 list-disc pl-5 text-sm text-zinc-400 space-y-1">
              <li>Clears all of your personal playlists, favorites, and play history</li>
              <li>Keeps your Discord link, username, profile picture, and server access</li>
            </ul>

            <div className="mt-6 pt-5 border-t border-white/10 flex flex-wrap items-center gap-3">
              {confirming ? (
                <>
                  <button
                    type="button"
                    onClick={() => void handleClearUserData()}
                    disabled={isClearing}
                    className="rounded-xl bg-red-500 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-red-400 disabled:opacity-50"
                  >
                    {isClearing ? 'Clearing...' : 'Confirm Clear Data'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirming(false)}
                    disabled={isClearing}
                    className="rounded-xl bg-white/10 px-4 py-2.5 text-sm font-semibold text-zinc-300 transition hover:bg-white/15 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setStatusMessage(null);
                    setConfirming(true);
                  }}
                  className="rounded-xl bg-red-500/15 border border-red-500/30 px-4 py-2.5 text-sm font-semibold text-red-300 transition hover:bg-red-500/25"
                >
                  Clear All User Data
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
