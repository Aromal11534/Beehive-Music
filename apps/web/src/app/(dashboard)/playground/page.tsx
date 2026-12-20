'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { fetchCached, getCached } from '@/lib/cache';
import { useGuilds } from '@/context/GuildContext';
import { FallbackImage } from '@/components/FallbackImage';
import { Icon } from '@/components/icons';

interface PlaygroundDevice {
  name: string;
  architecture: string;
  location: string;
  data_center: string;
  country: string;
  active_streams: number;
  total_servers: number;
}

interface PlaygroundNode {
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
  disk_avail_gb: number;
  active_players: number;
  max_players: number;
  rtt_ms: number | null;
  delivery_ms: number | null;
  frame_deficit_ratio: number;
  yt_blocked: boolean;
  uptime_s: number;
}

interface PlaygroundServer {
  guild_id: number;
  discord_guild_id: string;
  name: string;
  icon_url: string | null;
  role: string;
  is_streaming: boolean;
  is_paused: boolean;
  current_track_title: string | null;
  current_track_author: string | null;
  queue_length: number;
  assigned_node: string | null;
}

interface PlaygroundResponse {
  device: PlaygroundDevice;
  nodes?: PlaygroundNode[];
  servers: PlaygroundServer[];
}

interface ConnectorLine {
  id: string;
  path: string;
  variant: 'mesh' | 'streaming' | 'paused' | 'idle';
}

function buildOrthogonalPath(startX: number, startY: number, endX: number, endY: number): string {
  const dx = endX - startX;
  const dy = endY - startY;
  if (Math.abs(dx) < 2) {
    return `M ${startX} ${startY} L ${endX} ${endY}`;
  }
  const midY = startY + dy * 0.5;
  const r = Math.min(12, Math.abs(dx) / 2, Math.abs(dy) / 2);
  const dirX = dx > 0 ? 1 : -1;
  return [
    `M ${startX} ${startY}`,
    `L ${startX} ${midY - r}`,
    `Q ${startX} ${midY} ${startX + dirX * r} ${midY}`,
    `L ${endX - dirX * r} ${midY}`,
    `Q ${endX} ${midY} ${endX} ${midY + r}`,
    `L ${endX} ${endY}`,
  ].join(' ');
}

function CountryBadge({ country }: { country: string }) {
  const code = country.trim().toLowerCase();
  if (code === 'india' || code === 'in') {
    return (
      <span title="India" className="inline-flex h-4 w-6 shrink-0 overflow-hidden rounded-[2px] border border-white/15">
        <svg viewBox="0 0 24 16" className="h-full w-full" aria-hidden="true">
          <rect width="24" height="5.34" y="0" fill="#FF9933" />
          <rect width="24" height="5.34" y="5.33" fill="#FFFFFF" />
          <rect width="24" height="5.34" y="10.66" fill="#138808" />
          <circle cx="12" cy="8" r="1.7" fill="none" stroke="#000080" strokeWidth="0.6" />
        </svg>
      </span>
    );
  }
  if (code === 'australia' || code === 'au') {
    return (
      <span title="Australia" className="shrink-0 rounded border border-white/15 bg-[#00008B]/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
        AU
      </span>
    );
  }
  if (code === 'canada' || code === 'ca') {
    return (
      <span title="Canada" className="shrink-0 rounded border border-white/15 bg-red-600/60 px-1.5 py-0.5 text-[10px] font-medium text-white">
        CA
      </span>
    );
  }
  return (
    <span className="shrink-0 rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300">
      {country.slice(0, 2).toUpperCase()}
    </span>
  );
}

export default function PlaygroundPage() {
  const router = useRouter();
  const { setSelectedGuild } = useGuilds();
  const [data, setData] = useState<PlaygroundResponse | null>(() => getCached<PlaygroundResponse>('/stats/playground') ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lines, setLines] = useState<ConnectorLine[]>([]);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const deviceRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const serverRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const recomputeLines = useCallback((nodes: PlaygroundNode[], servers: PlaygroundServer[]) => {
    const stageEl = stageRef.current;
    const deviceEl = deviceRef.current;
    if (!stageEl || !deviceEl) {
      setLines([]);
      return;
    }

    const sRect = stageEl.getBoundingClientRect();
    const dRect = deviceEl.getBoundingClientRect();
    const hubX = dRect.left - sRect.left + dRect.width / 2;
    const hubY = dRect.bottom - sRect.top;

    const nextLines: ConnectorLine[] = [];

    if (nodes.length > 0) {
      for (const node of nodes) {
        const nodeEl = nodeRefs.current[node.name];
        if (!nodeEl) continue;
        const nRect = nodeEl.getBoundingClientRect();
        const endX = nRect.left - sRect.left + nRect.width / 2;
        const endY = nRect.top - sRect.top;
        nextLines.push({
          id: `hub-${node.name}`,
          path: buildOrthogonalPath(hubX, hubY, endX, endY),
          variant: node.connected ? 'mesh' : 'idle',
        });
      }
    }

    for (const srv of servers) {
      const srvEl = serverRefs.current[srv.discord_guild_id];
      if (!srvEl) continue;
      const srvRect = srvEl.getBoundingClientRect();
      const endX = srvRect.left - sRect.left + srvRect.width / 2;
      const endY = srvRect.top - sRect.top;

      let startX = hubX;
      let startY = hubY;
      if (nodes.length > 0) {
        const assignedEl = srv.assigned_node ? nodeRefs.current[srv.assigned_node] : null;
        const fallbackEl = nodeRefs.current[nodes[0].name];
        const sourceEl = assignedEl || fallbackEl;
        if (sourceEl) {
          const srcRect = sourceEl.getBoundingClientRect();
          startX = srcRect.left - sRect.left + srcRect.width / 2;
          startY = srcRect.bottom - sRect.top;
        }
      }

      nextLines.push({
        id: `srv-${srv.discord_guild_id}`,
        path: buildOrthogonalPath(startX, startY, endX, endY),
        variant: srv.is_streaming ? 'streaming' : srv.is_paused ? 'paused' : 'idle',
      });
    }

    setLines(nextLines);
  }, []);

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('[data-playground-node]')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    setIsPanning(true);
  }, [pan.x, pan.y]);

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    setPan({
      x: drag.originX + (e.clientX - drag.startX),
      y: drag.originY + (e.clientY - drag.startY),
    });
  }, []);

  const endPan = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setIsPanning(false);
  }, []);

  useEffect(() => {
    let active = true;
    const load = (force: boolean) => {
      void fetchCached<PlaygroundResponse>('/stats/playground', { force, ttlMs: 4000 })
        .then((res) => {
          if (!active) return;
          setData(res);
          setLoadError(null);
        })
        .catch((err: unknown) => {
          if (!active) return;
          if (!getCached<PlaygroundResponse>('/stats/playground')) {
            setLoadError(err instanceof Error ? err.message : 'Failed to load playground status.');
          }
        });
    };

    load(false);
    const interval = setInterval(() => load(true), 5000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    const nodes = data?.nodes ?? [];
    const servers = data?.servers ?? [];
    const canvasEl = canvasRef.current;
    if (!canvasEl) return;

    const rafId = requestAnimationFrame(() => recomputeLines(nodes, servers));
    const onResize = () => recomputeLines(nodes, servers);
    const observer = new ResizeObserver(onResize);
    observer.observe(canvasEl);
    window.addEventListener('resize', onResize);

    return () => {
      cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [data, recomputeLines]);

  const device = data?.device;
  const nodes = data?.nodes ?? [];
  const servers = data?.servers ?? [];

  return (
    <div className="absolute top-2 bottom-2 left-2 right-2 flex justify-center pointer-events-none animate-fade-in">
      <div
        className="relative flex w-full h-full pointer-events-auto flex-col overflow-hidden rounded-lg border border-white/5 bg-[#121212] text-white"
        style={{
          backgroundImage: 'radial-gradient(rgba(255, 255, 255, 0.09) 1px, transparent 1px)',
          backgroundSize: '22px 22px',
          backgroundPosition: `${pan.x}px ${pan.y}px`,
        }}
      >
        <style>{`
          @keyframes beehiveStreamFlow {
            from { stroke-dashoffset: 24; }
            to { stroke-dashoffset: 0; }
          }
          .stream-dash {
            animation: beehiveStreamFlow 0.9s linear infinite;
          }
        `}</style>

        {/* Interactive Node Canvas */}
        <div
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          className={`relative flex flex-1 min-h-0 flex-col items-center justify-center overflow-hidden touch-none px-6 pb-28 pt-6 ${
            isPanning ? 'cursor-grabbing select-none' : 'cursor-grab'
          }`}
        >
          <div
            ref={stageRef}
            className="relative flex w-full max-w-6xl flex-col items-center"
            style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0)` }}
          >
            {/* SVG Connector Overlay */}
            <svg
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
            >
              <defs>
                <filter id="stream-glow" x="-20%" y="-20%" width="140%" height="140%">
                  <feGaussianBlur stdDeviation="2.5" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>
              {lines.map((line) => (
                <g key={line.id}>
                  <path
                    d={line.path}
                    fill="none"
                    stroke={
                      line.variant === 'streaming'
                        ? 'rgba(16, 185, 129, 0.25)'
                        : line.variant === 'paused'
                          ? 'rgba(245, 158, 11, 0.35)'
                          : line.variant === 'mesh'
                            ? 'rgba(16, 185, 129, 0.22)'
                            : 'rgba(255, 255, 255, 0.14)'
                    }
                    strokeWidth={line.variant === 'streaming' ? 2 : 1.5}
                  />
                  {line.variant === 'streaming' && (
                    <path
                      d={line.path}
                      fill="none"
                      stroke="#10b981"
                      strokeWidth={2.5}
                      strokeLinecap="round"
                      strokeDasharray="3 9"
                      filter="url(#stream-glow)"
                      className="stream-dash"
                    />
                  )}
                </g>
              ))}
            </svg>

            {loadError && !device ? (
              <div className="relative z-10 rounded-xl border border-red-500/20 bg-red-500/10 px-5 py-3 text-sm text-red-200">
                {loadError}
              </div>
            ) : !device ? (
              <div className="relative z-10 flex items-center text-sm text-zinc-400">
                <Icon name="loader" className="mr-2 h-4 w-4 animate-spin" />
                Loading host topology...
              </div>
            ) : (
              <div className="relative z-10 flex w-full flex-col items-center gap-20">
                {/* Tier 1: Primary Hub / Router */}
                <div
                  ref={deviceRef}
                  data-playground-node
                  className="relative w-full max-w-[340px] cursor-default rounded-xl border border-white/10 bg-[#181818] shadow-2xl"
                >
                  <div className="flex items-start justify-between gap-4 p-4">
                    <div className="flex items-start gap-3.5 min-w-0">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-500/15 text-emerald-400">
                        <Icon name="server" className="h-5 w-5" />
                      </div>
                      <div className="min-w-0">
                        <h2 className="truncate text-sm font-semibold text-white">
                          {device.name}
                        </h2>
                        <p className="truncate text-xs text-zinc-300 mt-0.5">
                          {device.location}
                        </p>
                        <p className="truncate text-xs text-zinc-500 mt-0.5">
                          {device.architecture} · {device.data_center}
                        </p>
                      </div>
                    </div>
                    <CountryBadge country={device.country} />
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t border-white/10 px-4 py-2.5 text-[11px] text-zinc-400">
                    <span className="truncate">
                      {device.country} · {device.data_center}
                    </span>
                    <span className={`shrink-0 tabular-nums font-medium ${device.active_streams > 0 ? 'text-emerald-400' : 'text-zinc-500'}`}>
                      {device.active_streams}/{device.total_servers} live
                    </span>
                  </div>

                  <span className="absolute -bottom-1.5 left-1/2 h-3 w-3 -translate-x-1/2 rounded-full border-2 border-[#121212] bg-emerald-400" />
                </div>

                {/* Tier 2: Distributed Audio Nodes */}
                {nodes.length > 0 && (
                  <div className="flex flex-wrap items-stretch justify-center gap-4">
                    {nodes.map((node) => (
                      <div
                        key={node.name}
                        data-playground-node
                        ref={(el) => {
                          nodeRefs.current[node.name] = el;
                        }}
                        className={`relative flex w-[235px] cursor-default flex-col rounded-xl border bg-[#181818] text-left shadow-xl ${
                          node.yt_blocked
                            ? 'border-amber-500/40'
                            : node.connected
                              ? 'border-emerald-500/35'
                              : 'border-white/10 opacity-75'
                        }`}
                      >
                        <span
                          className={`absolute -top-1.5 left-1/2 h-2.5 w-2.5 -translate-x-1/2 rounded-full border-2 border-[#121212] ${
                            node.yt_blocked
                              ? 'bg-amber-400'
                              : node.connected
                                ? 'bg-emerald-400'
                                : 'bg-zinc-600'
                          }`}
                        />
                        <div className="flex items-start justify-between gap-2 p-3.5">
                          <div className="min-w-0">
                            <p className="truncate text-xs font-semibold text-white">
                              {node.label}
                            </p>
                            <p className="truncate text-[11px] text-zinc-400 mt-0.5">
                              {node.location}
                            </p>
                            <p className="truncate text-[10px] text-zinc-500 mt-0.5">
                              {node.architecture} · {node.data_center}
                            </p>
                          </div>
                          <CountryBadge country={node.country} />
                        </div>
                        <div className="mt-auto flex items-center justify-between gap-2 border-t border-white/10 px-3.5 py-2 text-[10px] tabular-nums text-zinc-400">
                          <span>
                            {node.active_players}/{node.max_players} streams
                            {node.rtt_ms !== null ? ` · ${node.rtt_ms}ms` : ''}
                          </span>
                          <span className={node.yt_blocked ? 'text-amber-400 font-medium' : node.connected ? 'text-emerald-400 font-medium' : 'text-zinc-500'}>
                            {node.yt_blocked ? 'YT limit' : node.connected ? `score ${Math.round(node.score)}` : 'offline'}
                          </span>
                        </div>
                        <span
                          className={`absolute -bottom-1.5 left-1/2 h-2.5 w-2.5 -translate-x-1/2 rounded-full border-2 border-[#121212] ${
                            node.connected ? 'bg-emerald-400' : 'bg-zinc-600'
                          }`}
                        />
                      </div>
                    ))}
                  </div>
                )}

                {/* Tier 3: Accessible Discord Servers */}
                {servers.length > 0 ? (
                  <div className="flex flex-wrap items-stretch justify-center gap-5">
                    {servers.map((srv) => (
                      <button
                        key={srv.discord_guild_id}
                        data-playground-node
                        ref={(el) => {
                          serverRefs.current[srv.discord_guild_id] = el;
                        }}
                        type="button"
                        onClick={() => {
                          setSelectedGuild(srv.discord_guild_id);
                          router.push('/');
                        }}
                        className={`group relative flex w-[250px] flex-col rounded-xl border bg-[#181818] text-left transition cursor-pointer hover:bg-[#202020] ${
                          srv.is_streaming
                            ? 'border-emerald-500/45 shadow-[0_0_24px_rgba(16,185,129,0.14)]'
                            : srv.is_paused
                              ? 'border-amber-500/35'
                              : 'border-white/10 hover:border-white/20'
                        }`}
                      >
                        <span
                          className={`absolute -top-1.5 left-1/2 h-3 w-3 -translate-x-1/2 rounded-full border-2 border-[#121212] ${
                            srv.is_streaming
                              ? 'bg-emerald-400'
                              : srv.is_paused
                                ? 'bg-amber-400'
                                : 'bg-zinc-600'
                          }`}
                        />

                        <div className="flex items-center gap-3 p-3.5">
                          <div className="relative flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-zinc-800">
                            {srv.icon_url ? (
                              <FallbackImage
                                src={srv.icon_url}
                                alt={srv.name}
                                className="object-cover"
                                sizes="40px"
                              />
                            ) : (
                              <Icon
                                name="server"
                                className={`h-5 w-5 ${srv.is_streaming ? 'text-emerald-400' : 'text-zinc-400'}`}
                              />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-semibold text-white group-hover:text-emerald-400 transition">
                              {srv.name}
                            </p>
                            <p className="text-[11px] text-zinc-500 capitalize">
                              {srv.role} · {srv.queue_length} queued
                            </p>
                          </div>
                        </div>

                        <div className="mt-auto flex items-center gap-2 border-t border-white/10 px-3.5 py-2 text-[11px]">
                          <span
                            className={`truncate font-medium ${
                              srv.is_streaming
                                ? 'text-emerald-400'
                                : srv.is_paused
                                  ? 'text-amber-400'
                                  : 'text-zinc-500'
                            }`}
                            title={srv.current_track_title || undefined}
                          >
                            {srv.is_streaming
                              ? srv.current_track_title || 'Streaming'
                              : srv.is_paused
                                ? `Paused: ${srv.current_track_title || 'Track'}`
                                : 'Idle'}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-white/10 bg-white/5 px-6 py-4 text-sm text-zinc-400">
                    No accessible Discord servers connected yet.
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
