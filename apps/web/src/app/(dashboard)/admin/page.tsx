'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import { toast } from 'sonner';
import { useAuth } from '@/context/AuthContext';
import { api, ApiError, getApiBase } from '@/lib/api';
import { fetchCached, getCached } from '@/lib/cache';
import type { User } from '@/lib/types';
import { Icon } from '@/components/icons';
import { FallbackImage } from '@/components/FallbackImage';

type AdminTab = 'infrastructure' | 'players' | 'sessions' | 'users';

interface UsersResponse {
  users: User[];
}

interface AdminHealth {
  overall: 'healthy' | 'degraded' | 'critical';
  api: string;
  database: string;
  redis: string;
  bot: string;
  cluster_updated_at: number | null;
  nodes_online: number;
  nodes_total: number;
  yt_limited_nodes: number;
}

interface AdminSummary {
  total_users: number;
  active_users: number;
  active_player_sessions: number;
  streaming_players: number;
  active_web_sessions: number;
  total_guilds: number;
}

interface AdminPlayerSession {
  guild_id: string;
  guild_name: string;
  icon_url: string | null;
  status: 'playing' | 'paused' | 'idle';
  track_title: string | null;
  track_author: string | null;
  track_url: string | null;
  artwork_url: string | null;
  position_ms: number;
  duration_ms: number;
  queue_length: number;
  volume: number;
  loop_mode: string;
  node_name: string | null;
  node_location: string | null;
  node_dc: string | null;
  requested_by: string | null;
  requested_by_id: string | null;
}

interface AdminWebSession {
  id: number;
  user_id: number;
  username: string;
  display_name: string;
  is_admin: boolean;
  avatar_path: string | null;
  ip_address: string | null;
  user_agent: string | null;
  created_at: string | null;
  expires_at: string | null;
}

interface AdminNode {
  name: string;
  label: string;
  region: string;
  country: string;
  location: string;
  data_center: string;
  architecture: string;
  connected: boolean;
  online: boolean;
  is_residential: boolean;
  score: number;
  cpu_percent: number;
  load_1m: number;
  ram_avail_mb: number;
  ram_total_mb: number;
  ram_used_mb: number;
  ram_used_pct: number;
  disk_avail_gb: number;
  active_players: number;
  max_players: number;
  rtt_ms: number | null;
  delivery_ms: number | null;
  frame_deficit_ratio: number;
  yt_blocked: boolean;
  uptime_s: number;
  override_allowed: boolean;
  override_block_reason: string | null;
  override_cap: number;
  health_status: 'healthy' | 'warning' | 'offline';
  assigned_guilds: Array<{ guild_id: string; name: string; status: string }>;
}

interface AdminOverview {
  generated_at: string;
  health: AdminHealth;
  summary: AdminSummary;
  player_sessions: AdminPlayerSession[];
  web_sessions: AdminWebSession[];
  nodes: AdminNode[];
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '0:00';
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatUptime(seconds: number): string {
  if (!seconds || seconds <= 0) return '—';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatDataCenter(dc: string): string {
  const stripped = dc.replace(/^(OCI|OVH|Oracle|AWS|GCP|Azure)\s+/i, '').trim();
  const normalized = stripped.toLowerCase();
  if (normalized === 'au' || normalized === 'dedicated') return 'au-sydney-1';
  if (normalized === 'bhs') return 'ca-montreal-1';
  if (normalized === 'homelab') return 'homelab';
  return stripped || dc;
}

function formatRamGb(mb: number): string {
  if (!mb || mb <= 0) return '—';
  return `${(mb / 1024).toFixed(1)}G`;
}

function summarizeUserAgent(ua: string | null): string {
  if (!ua) return 'Unknown';
  const browser = ua.includes('Edg/')
    ? 'Edge'
    : ua.includes('Chrome/')
      ? 'Chrome'
      : ua.includes('Firefox/')
        ? 'Firefox'
        : ua.includes('Safari/')
          ? 'Safari'
          : 'Browser';
  const os = ua.includes('Windows')
    ? 'Windows'
    : ua.includes('Android')
      ? 'Android'
      : ua.includes('iPhone') || ua.includes('iPad')
        ? 'iOS'
        : ua.includes('Mac OS X')
          ? 'macOS'
          : ua.includes('Linux')
            ? 'Linux'
            : '';
  return os ? `${browser} / ${os}` : browser;
}

function barTone(pct: number): string {
  if (pct >= 85) return 'bg-red-400';
  if (pct >= 70) return 'bg-amber-400';
  return 'bg-zinc-200';
}

function statusTextTone(status: 'healthy' | 'warning' | 'degraded' | 'offline' | 'critical'): string {
  if (status === 'healthy') return 'text-emerald-400';
  if (status === 'warning' || status === 'degraded') return 'text-amber-400';
  return 'text-red-400';
}

function InlineBar({ pct }: { pct: number }) {
  return (
    <div className="h-1 w-14 rounded-full bg-white/10 overflow-hidden shrink-0">
      <div
        className={`h-full rounded-full transition-all ${barTone(pct)}`}
        style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
      />
    </div>
  );
}

export default function AdminPage() {
  const { user } = useAuth();
  const router = useRouter();

  const [tab, setTab] = useState<AdminTab>('infrastructure');
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [users, setUsers] = useState<User[]>(() => getCached<UsersResponse>('/users?page=1&page_size=50')?.users ?? []);
  const [search, setSearch] = useState('');
  const [revokingId, setRevokingId] = useState<number | null>(null);
  const [disconnectingGuildId, setDisconnectingGuildId] = useState<string | null>(null);

  const loadOverview = useCallback(async (showSpinner = false) => {
    if (showSpinner) setRefreshing(true);
    try {
      const data = await api.get<AdminOverview>('/admin/overview');
      setOverview(data);
      setOverviewError(null);
    } catch (err: unknown) {
      setOverviewError(err instanceof ApiError ? err.message : 'Failed to load admin overview.');
    } finally {
      if (showSpinner) setRefreshing(false);
    }
  }, []);

  const loadUsers = useCallback(async (q?: string) => {
    try {
      const path = `/users?page=1&page_size=50${q ? `&search=${encodeURIComponent(q)}` : ''}`;
      const data = q ? await api.get<UsersResponse>(path) : await fetchCached<UsersResponse>(path);
      setUsers(data.users || []);
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    if (user && !user.is_admin) {
      router.push('/');
      return;
    }
    if (!user?.is_admin) return;

    let cancelled = false;
    void api.get<AdminOverview>('/admin/overview').then((data) => {
      if (!cancelled) {
        setOverview(data);
        setOverviewError(null);
      }
    }).catch((err: unknown) => {
      if (!cancelled) {
        setOverviewError(err instanceof ApiError ? err.message : 'Failed to load admin overview.');
      }
    });
    void fetchCached<UsersResponse>('/users?page=1&page_size=50').then((data) => {
      if (!cancelled) setUsers(data.users || []);
    }).catch(() => {});

    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void api.get<AdminOverview>('/admin/overview').then((data) => {
        if (!cancelled) {
          setOverview(data);
          setOverviewError(null);
        }
      }).catch(() => {});
    }, 10000);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [user, router]);

  const handleDisconnectPlayer = async (guildId: string, guildName: string) => {
    setDisconnectingGuildId(guildId);
    try {
      await api.delete(`/admin/player-sessions/${guildId}`);
      toast.success(`Disconnected bot from ${guildName}.`);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              player_sessions: prev.player_sessions.filter((p) => p.guild_id !== guildId),
            }
          : prev
      );
      setTimeout(() => void loadOverview(false), 1200);
    } catch (err: unknown) {
      toast.error(err instanceof ApiError ? err.message : 'Failed to disconnect player session.');
    } finally {
      setDisconnectingGuildId(null);
    }
  };

  const handleRevokeSession = async (sessionId: number) => {
    setRevokingId(sessionId);
    try {
      await api.delete(`/admin/sessions/${sessionId}`);
      toast.success('Web session revoked.');
      await loadOverview(false);
    } catch (err: unknown) {
      toast.error(err instanceof ApiError ? err.message : 'Failed to revoke session.');
    } finally {
      setRevokingId(null);
    }
  };

  const health = overview?.health;
  const summary = overview?.summary;
  const nodes = overview?.nodes ?? [];
  const playerSessions = overview?.player_sessions ?? [];
  const webSessions = overview?.web_sessions ?? [];

  const tabs: Array<{ key: AdminTab; label: string; count?: number }> = [
    { key: 'infrastructure', label: 'Infrastructure', count: nodes.length || undefined },
    { key: 'players', label: 'Player Sessions', count: summary?.active_player_sessions ?? 0 },
    { key: 'sessions', label: 'Web Sessions', count: summary?.active_web_sessions ?? 0 },
    { key: 'users', label: 'Users', count: summary?.total_users ?? users.length },
  ];

  const coreServices: Array<{ name: string; status: 'healthy' | 'warning' | 'offline'; value: string }> = health
    ? [
        { name: 'API', status: health.api === 'healthy' ? 'healthy' : 'offline', value: health.api },
        { name: 'Database', status: health.database === 'connected' ? 'healthy' : 'offline', value: health.database },
        { name: 'Redis', status: health.redis === 'connected' ? 'healthy' : 'offline', value: health.redis },
        { name: 'Bot', status: health.bot === 'online' ? 'healthy' : 'offline', value: health.bot },
        {
          name: 'Nodes',
          status:
            health.nodes_total === 0
              ? 'warning'
              : health.nodes_online === health.nodes_total && health.yt_limited_nodes === 0
                ? 'healthy'
                : health.nodes_online > 0
                  ? 'warning'
                  : 'offline',
          value: `${health.nodes_online}/${health.nodes_total}${health.yt_limited_nodes > 0 ? ` (${health.yt_limited_nodes} limit)` : ''}`,
        },
      ]
    : [];

  return (
    <div className="lg:absolute lg:top-2 lg:bottom-[90px] lg:left-2 lg:right-2 flex flex-col min-h-0 animate-fade-in">
      <div className="flex flex-col flex-1 min-h-0 rounded-lg bg-[#121212] overflow-hidden">
        {/* Top Bar */}
        <header className="shrink-0 h-14 px-6 flex items-center justify-between gap-4 border-b border-white/[0.06]">
          <div className="flex items-baseline gap-3 min-w-0">
            <h1 className="text-base font-semibold text-white tracking-tight">Admin</h1>
            <span className="hidden sm:inline text-xs text-zinc-500 truncate">
              System health, node load, sessions & users
            </span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {overview?.generated_at && (
              <span className="hidden sm:inline font-mono text-[11px] text-zinc-500 tabular-nums">
                {new Date(overview.generated_at).toLocaleTimeString()}
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                void loadOverview(true);
                if (tab === 'users') void loadUsers(search);
              }}
              disabled={refreshing}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-white/10 px-2.5 text-xs font-medium text-zinc-300 transition hover:bg-white/[0.06] hover:text-white disabled:opacity-50 cursor-pointer"
            >
              <Icon name="refresh-cw" className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </header>

        {overviewError && (
          <div className="shrink-0 px-6 py-2.5 border-b border-red-500/20 bg-red-500/10 text-xs text-red-200">
            {overviewError}
          </div>
        )}

        {/* Unified Divided Metrics Strip (no floating cards) */}
        <div className="shrink-0 grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-white/[0.06] border-b border-white/[0.06]">
          <div className="px-6 py-4">
            <p className="text-xs text-zinc-500">System health</p>
            <div className="mt-1 flex items-baseline justify-between gap-2">
              <span className={`text-lg font-semibold capitalize ${health ? statusTextTone(health.overall) : 'text-zinc-500'}`}>
                {health ? health.overall : '—'}
              </span>
              <span className="font-mono text-xs text-zinc-500 tabular-nums">
                {health ? `${health.nodes_online}/${health.nodes_total} nodes` : ''}
              </span>
            </div>
          </div>

          <div className="px-6 py-4">
            <p className="text-xs text-zinc-500">Active players</p>
            <div className="mt-1 flex items-baseline gap-2 tabular-nums">
              <span className="text-lg font-semibold text-white">
                {summary?.streaming_players ?? '—'}
              </span>
              {summary && (
                <span className="text-xs text-zinc-500">
                  {summary.active_player_sessions} {summary.active_player_sessions === 1 ? 'session' : 'sessions'}
                </span>
              )}
            </div>
          </div>

          <div className="px-6 py-4">
            <p className="text-xs text-zinc-500">Web sessions</p>
            <div className="mt-1 flex items-baseline gap-2 tabular-nums">
              <span className="text-lg font-semibold text-white">
                {summary?.active_web_sessions ?? '—'}
              </span>
              <span className="text-xs text-zinc-500">active</span>
            </div>
          </div>

          <div className="px-6 py-4">
            <p className="text-xs text-zinc-500">Users</p>
            <div className="mt-1 flex items-baseline gap-2 tabular-nums">
              <span className="text-lg font-semibold text-white">
                {summary?.total_users ?? users.length}
              </span>
              {summary && (
                <span className="text-xs text-zinc-500">
                  {summary.active_users} active
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="shrink-0 h-11 px-6 border-b border-white/[0.06] flex items-center">
          <div role="tablist" aria-label="Admin sections" className="flex h-full items-center gap-6 overflow-x-auto overflow-y-hidden">
            {tabs.map((t) => {
              const active = tab === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(t.key)}
                  className={`relative flex h-full shrink-0 items-center gap-1.5 text-sm font-medium transition cursor-pointer whitespace-nowrap ${
                    active ? 'text-white' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <span>{t.label}</span>
                  {t.count !== undefined && (
                    <span className={`font-mono text-[11px] tabular-nums ${active ? 'text-emerald-400' : 'text-zinc-500'}`}>
                      {t.count}
                    </span>
                  )}
                  <span
                    className={`absolute bottom-0 left-0 right-0 h-0.5 bg-emerald-400 transition-opacity ${
                      active ? 'opacity-100' : 'opacity-0'
                    }`}
                  />
                </button>
              );
            })}
          </div>
        </div>

        {/* Scrollable Content Region */}
        <div className="flex-1 min-h-0 overflow-y-auto">
          {/* Infrastructure: compact service strip + dense ops table */}
          {tab === 'infrastructure' && (
            <div>
              {coreServices.length > 0 && (
                <div className="px-6 py-2.5 border-b border-white/[0.06] flex flex-wrap items-center gap-x-6 gap-y-2 bg-black/20 text-xs">
                  {coreServices.map((svc) => (
                    <div key={svc.name} className="flex items-center gap-2">
                      <span className="text-zinc-500">{svc.name}</span>
                      <span className={`font-mono font-medium ${statusTextTone(svc.status)}`}>
                        {svc.value}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {nodes.length === 0 ? (
                <div className="p-12 text-center text-sm text-zinc-500">
                  No node telemetry available right now.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[900px] border-collapse">
                    <thead>
                      <tr className="border-b border-white/[0.06] text-[11px] font-medium text-zinc-500 uppercase tracking-wider">
                        <th className="py-2.5 pl-6 pr-3 text-left">Node</th>
                        <th className="py-2.5 px-3 text-left">DC</th>
                        <th className="py-2.5 px-3 text-left">Status</th>
                        <th className="py-2.5 px-3 text-left">CPU</th>
                        <th className="py-2.5 px-3 text-left">RAM</th>
                        <th className="py-2.5 px-3 text-left">Players</th>
                        <th className="py-2.5 px-3 text-right">Disk free</th>
                        <th className="py-2.5 px-3 text-right">RTT</th>
                        <th className="py-2.5 px-3 text-right">Loss</th>
                        <th className="py-2.5 px-3 text-right">Uptime</th>
                        <th className="py-2.5 pl-3 pr-6 text-right">Score</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.05] text-xs">
                      {nodes.map((node) => {
                        const playerPct = node.max_players > 0 ? Math.round((node.active_players / node.max_players) * 100) : 0;
                        const dc = formatDataCenter(node.data_center);
                        const statusLabel =
                          node.health_status === 'offline'
                            ? 'offline'
                            : node.yt_blocked
                              ? 'yt-limit'
                              : node.health_status === 'warning'
                                ? 'warning'
                                : 'healthy';

                        return (
                          <tr key={node.name} className="hover:bg-white/[0.025] transition align-middle">
                            <td className="py-3.5 pl-6 pr-3">
                              <div className="font-medium text-zinc-100">{node.label}</div>
                              <div className="mt-0.5 text-[11px] text-zinc-500">
                                {node.location} · {node.architecture}
                                {node.assigned_guilds.length > 0 && (
                                  <span className="text-zinc-400">
                                    {' '}· {node.assigned_guilds.map((g) => g.name).join(', ')}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-3.5 px-3 font-mono text-zinc-300">{dc}</td>
                            <td className={`py-3.5 px-3 font-mono font-medium ${statusTextTone(node.health_status)}`}>
                              {statusLabel}
                            </td>
                            <td className="py-3.5 px-3">
                              <div className="flex items-center gap-2.5 tabular-nums">
                                <InlineBar pct={node.cpu_percent} />
                                <span className="text-zinc-200 w-10">{node.cpu_percent.toFixed(1)}%</span>
                              </div>
                            </td>
                            <td className="py-3.5 px-3">
                              <div className="flex items-center gap-2.5 tabular-nums">
                                <InlineBar pct={node.ram_used_pct} />
                                <span className="text-zinc-200 whitespace-nowrap">
                                  {node.ram_total_mb > 0
                                    ? `${formatRamGb(node.ram_used_mb)} / ${formatRamGb(node.ram_total_mb)}`
                                    : '—'}
                                </span>
                              </div>
                            </td>
                            <td className="py-3.5 px-3">
                              <div className="flex items-center gap-2.5 tabular-nums">
                                <InlineBar pct={playerPct} />
                                <span className="text-zinc-200 whitespace-nowrap">
                                  {node.active_players}/{node.max_players}
                                </span>
                              </div>
                            </td>
                            <td className="py-3.5 px-3 text-right font-mono tabular-nums text-zinc-300">
                              {node.disk_avail_gb > 0 ? `${node.disk_avail_gb.toFixed(1)}G` : '—'}
                            </td>
                            <td className="py-3.5 px-3 text-right font-mono tabular-nums text-zinc-300">
                              {node.rtt_ms != null ? `${Math.round(node.rtt_ms)}ms` : '—'}
                            </td>
                            <td className={`py-3.5 px-3 text-right font-mono tabular-nums ${node.frame_deficit_ratio > 0.05 ? 'text-red-400' : 'text-zinc-400'}`}>
                              {(node.frame_deficit_ratio * 100).toFixed(1)}%
                            </td>
                            <td className="py-3.5 px-3 text-right font-mono tabular-nums text-zinc-400">
                              {formatUptime(node.uptime_s)}
                            </td>
                            <td className="py-3.5 pl-3 pr-6 text-right font-mono tabular-nums text-zinc-200">
                              {Math.round(node.score)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Player Sessions */}
          {tab === 'players' && (
            <div>
              {playerSessions.length === 0 ? (
                <div className="p-12 text-center text-sm text-zinc-500">
                  No active player sessions right now.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[760px] border-collapse">
                    <thead>
                      <tr className="border-b border-white/[0.06] text-[11px] font-medium text-zinc-500 uppercase tracking-wider">
                        <th className="py-2.5 pl-6 pr-3 text-left">Server</th>
                        <th className="py-2.5 px-3 text-left">Track</th>
                        <th className="py-2.5 px-3 text-left">State</th>
                        <th className="py-2.5 px-3 text-left">Node</th>
                        <th className="py-2.5 px-3 text-right">Queue</th>
                        <th className="py-2.5 px-3 text-right">Vol</th>
                        <th className="py-2.5 px-3 text-right">Progress</th>
                        <th className="py-2.5 pl-3 pr-6 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.05] text-xs">
                      {playerSessions.map((ps) => {
                        const pct = ps.duration_ms > 0 ? Math.min(100, Math.round((ps.position_ms / ps.duration_ms) * 100)) : 0;
                        const stateTone =
                          ps.status === 'playing' ? 'text-emerald-400' : ps.status === 'paused' ? 'text-amber-400' : 'text-zinc-500';
                        return (
                          <tr key={ps.guild_id} className="hover:bg-white/[0.025] transition align-middle">
                            <td className="py-3 pl-6 pr-3">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <div className="relative h-8 w-8 shrink-0 overflow-hidden rounded bg-zinc-800">
                                  <FallbackImage src={ps.icon_url || ps.artwork_url} alt={ps.guild_name} className="object-cover" sizes="32px" fallbackIcon="music" />
                                </div>
                                <div className="min-w-0">
                                  <div className="font-medium text-zinc-100 truncate max-w-[180px]">{ps.guild_name}</div>
                                  {ps.requested_by && (
                                    <div className="text-[11px] text-zinc-500 truncate">by {ps.requested_by}</div>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="py-3 px-3">
                              <div className="text-zinc-200 truncate max-w-[260px]">{ps.track_title || '—'}</div>
                              {ps.track_author && (
                                <div className="text-[11px] text-zinc-500 truncate max-w-[260px]">{ps.track_author}</div>
                              )}
                            </td>
                            <td className="py-3 px-3 font-mono whitespace-nowrap">
                              <span className={stateTone}>{ps.status}</span>
                              {ps.loop_mode === 'queue' && (
                                <span className="ml-1.5 text-zinc-400">· 24x7</span>
                              )}
                            </td>
                            <td className="py-3 px-3 font-mono text-zinc-300 whitespace-nowrap">
                              {ps.node_dc ? formatDataCenter(ps.node_dc) : ps.node_name || '—'}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-zinc-300">
                              {ps.queue_length}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-zinc-400">
                              {ps.volume}%
                            </td>
                            <td className="py-3 px-3 text-right">
                              {ps.duration_ms > 0 ? (
                                <div className="inline-flex items-center gap-2 tabular-nums">
                                  <InlineBar pct={pct} />
                                  <span className="font-mono text-zinc-400 whitespace-nowrap">
                                    {formatDuration(ps.position_ms)} / {formatDuration(ps.duration_ms)}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-zinc-500">—</span>
                              )}
                            </td>
                            <td className="py-3 pl-3 pr-6 text-right">
                              <button
                                type="button"
                                disabled={disconnectingGuildId === ps.guild_id}
                                onClick={() => void handleDisconnectPlayer(ps.guild_id, ps.guild_name)}
                                className="text-xs font-medium text-red-400 hover:text-red-300 disabled:opacity-40 cursor-pointer transition whitespace-nowrap"
                              >
                                {disconnectingGuildId === ps.guild_id ? 'Stopping...' : 'Disconnect'}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Active Website User Sessions */}
          {tab === 'sessions' && (
            <div>
              {webSessions.length === 0 ? (
                <div className="p-12 text-center text-sm text-zinc-500">
                  No active website sessions found.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[680px] border-collapse">
                    <thead>
                      <tr className="border-b border-white/[0.06] text-[11px] font-medium text-zinc-500 uppercase tracking-wider">
                        <th className="py-2.5 pl-6 pr-3 text-left">User</th>
                        <th className="py-2.5 px-3 text-left">Client</th>
                        <th className="py-2.5 px-3 text-left">IP</th>
                        <th className="py-2.5 px-3 text-left">Created</th>
                        <th className="py-2.5 px-3 text-left">Expires</th>
                        <th className="py-2.5 pl-3 pr-6 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.05] text-xs">
                      {webSessions.map((s) => {
                        const avatarFilename = s.avatar_path ? s.avatar_path.split(/[/\\]/).pop() : null;
                        const avatarUrl = avatarFilename ? `${getApiBase()}/avatars/${avatarFilename}` : null;
                        return (
                          <tr key={s.id} className="hover:bg-white/[0.025] transition align-middle">
                            <td className="py-3 pl-6 pr-3">
                              <div className="flex items-center gap-2.5">
                                <div className="w-7 h-7 rounded-full bg-zinc-800 flex items-center justify-center text-zinc-200 text-xs font-medium overflow-hidden shrink-0">
                                  {avatarUrl ? (
                                    <Image src={avatarUrl} alt="Avatar" width={28} height={28} unoptimized className="w-full h-full object-cover" />
                                  ) : (
                                    s.display_name?.[0]?.toUpperCase() || '?'
                                  )}
                                </div>
                                <div className="min-w-0">
                                  <div className="font-medium text-zinc-100 truncate">{s.display_name}</div>
                                  <div className="text-[11px] text-zinc-500 truncate">
                                    @{s.username}{s.is_admin ? ' · admin' : ''}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="py-3 px-3 text-zinc-300">{summarizeUserAgent(s.user_agent)}</td>
                            <td className="py-3 px-3 font-mono text-zinc-400">{s.ip_address || '—'}</td>
                            <td className="py-3 px-3 font-mono text-zinc-400 tabular-nums">
                              {s.created_at ? new Date(s.created_at).toLocaleString() : '—'}
                            </td>
                            <td className="py-3 px-3 font-mono text-zinc-400 tabular-nums">
                              {s.expires_at ? new Date(s.expires_at).toLocaleDateString() : '—'}
                            </td>
                            <td className="py-3 pl-3 pr-6 text-right">
                              <button
                                type="button"
                                disabled={revokingId === s.id}
                                onClick={() => void handleRevokeSession(s.id)}
                                className="text-xs font-medium text-red-400 hover:text-red-300 disabled:opacity-40 cursor-pointer transition"
                              >
                                {revokingId === s.id ? 'Revoking...' : 'Revoke'}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Users */}
          {tab === 'users' && (
            <div>
              <div className="px-6 py-3 border-b border-white/[0.06]">
                <div className="relative max-w-sm">
                  <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                      void loadUsers(e.target.value);
                    }}
                    placeholder="Filter users..."
                    className="w-full rounded-md bg-white/[0.04] border border-white/[0.08] py-1.5 pl-8 pr-3 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-emerald-500/40"
                  />
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] border-collapse">
                  <thead>
                    <tr className="border-b border-white/[0.06] text-[11px] font-medium text-zinc-500 uppercase tracking-wider">
                      <th className="py-2.5 pl-6 pr-3 text-left">User</th>
                      <th className="py-2.5 px-3 text-left">Email</th>
                      <th className="py-2.5 px-3 text-left">Status</th>
                      <th className="py-2.5 px-3 text-left">Role</th>
                      <th className="py-2.5 pl-3 pr-6 text-right">Joined</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05] text-xs">
                    {users.map((u) => {
                      const avatarFilename = u.avatar_path ? u.avatar_path.split(/[/\\]/).pop() : null;
                      const avatarUrl = avatarFilename ? `${getApiBase()}/avatars/${avatarFilename}` : null;

                      return (
                        <tr key={u.id} className="hover:bg-white/[0.025] transition align-middle">
                          <td className="py-3 pl-6 pr-3">
                            <div className="flex items-center gap-2.5">
                              <div className="w-7 h-7 rounded-full bg-zinc-800 flex items-center justify-center text-zinc-200 text-xs font-medium overflow-hidden shrink-0">
                                {avatarUrl ? (
                                  <Image src={avatarUrl} alt="Avatar" width={28} height={28} unoptimized className="w-full h-full object-cover" />
                                ) : (
                                  u.display_name?.[0]?.toUpperCase()
                                )}
                              </div>
                              <div>
                                <div className="font-medium text-zinc-100">{u.display_name}</div>
                                <div className="text-[11px] text-zinc-500">@{u.username}</div>
                              </div>
                            </div>
                          </td>
                          <td className="py-3 px-3 text-zinc-400">{u.email || '—'}</td>
                          <td className={`py-3 px-3 font-mono ${u.is_active ? 'text-emerald-400' : 'text-red-400'}`}>
                            {u.is_active ? 'active' : 'inactive'}
                          </td>
                          <td className={`py-3 px-3 font-mono ${u.is_admin ? 'text-amber-400' : 'text-zinc-500'}`}>
                            {u.is_admin ? 'admin' : 'user'}
                          </td>
                          <td className="py-3 pl-3 pr-6 text-right font-mono text-zinc-400 tabular-nums">
                            {u.created_at ? new Date(u.created_at).toLocaleDateString() : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
