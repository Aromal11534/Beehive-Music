'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { fetchCached, getCached } from '@/lib/cache';
import { useGuilds } from '@/context/GuildContext';
import { FallbackImage } from '@/components/FallbackImage';
import { BrandMark, Icon } from '@/components/icons';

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
  client_rtt_ms: number | null;
  client_rtt_estimated: boolean;
  delivery_ms: number | null;
  frame_deficit_ratio: number;
  yt_blocked: boolean;
  uptime_s: number;
  override_allowed: boolean;
  override_block_reason: string | null;
  override_cap: number;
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
  recommended_node: string | null;
  override_node: string | null;
  override_ttl_s: number | null;
  override_fallback_active: boolean;
}

interface PlaygroundResponse {
  device: PlaygroundDevice;
  nodes?: PlaygroundNode[];
  servers: PlaygroundServer[];
  viewer_country?: string | null;
  viewer_region?: string | null;
}

interface OverrideResponse {
  guild_id: string;
  override_node: string | null;
  override_ttl_s: number | null;
  message: string;
}

interface ConnectorLine {
  id: string;
  path: string;
  variant: 'mesh' | 'mesh-offline' | 'streaming' | 'paused' | 'pinned' | 'idle';
  midX?: number;
  midY?: number;
  overrideGuildId?: string | null;
}

interface WireDragState {
  pointerId: number;
  kind: 'from-node' | 'from-server';
  sourceId: string;
  startX: number;
  startY: number;
  currX: number;
  currY: number;
  hoverNodeId: string | null;
  hoverServerId: string | null;
  blockedReason: string | null;
}

function formatNodeTitle(label: string): string {
  const cleaned = label.replace(/\s*\([^)]*\)\s*/g, '').trim();
  return cleaned || label;
}

function formatDataCenter(dc: string): string {
  const stripped = dc.replace(/^(OCI|OVH|Oracle|AWS|GCP|Azure)\s+/i, '').trim();
  const normalized = stripped.toLowerCase();
  if (normalized === 'au' || normalized === 'dedicated') return 'au-sydney-1';
  if (normalized === 'bhs') return 'ca-montreal-1';
  if (normalized === 'homelab') return 'homelab';
  return stripped || dc;
}

function formatTtl(seconds: number | null): string | null {
  if (!seconds || seconds <= 0) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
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

function buildBezierPreview(startX: number, startY: number, endX: number, endY: number): string {
  const dy = Math.abs(endY - startY);
  const bend = Math.max(42, dy * 0.5);
  const c1y = endY >= startY ? startY + bend : startY - bend;
  const c2y = endY >= startY ? endY - bend : endY + bend;
  return `M ${startX} ${startY} C ${startX} ${c1y}, ${endX} ${c2y}, ${endX} ${endY}`;
}

function CountryBadge({ country }: { country: string }) {
  const code = country.trim().toLowerCase();
  if (code === 'india' || code === 'in') {
    return (
      <span title="India" className="inline-flex h-5 w-7 shrink-0 overflow-hidden rounded-[2px] ring-1 ring-white/15">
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
      <span title="Australia" className="inline-flex h-5 w-7 shrink-0 overflow-hidden rounded-[2px] ring-1 ring-white/15">
        <svg viewBox="0 0 24 16" className="h-full w-full" aria-hidden="true">
          <rect width="24" height="16" fill="#00008B" />
          <rect x="0" y="0" width="12" height="8" fill="#00008B" />
          <path d="M0,0 L12,8 M12,0 L0,8" stroke="#FFFFFF" strokeWidth="1.6" />
          <path d="M0,0 L12,8 M12,0 L0,8" stroke="#CF142B" strokeWidth="0.7" />
          <path d="M6,0 V8 M0,4 H12" stroke="#FFFFFF" strokeWidth="2.4" />
          <path d="M6,0 V8 M0,4 H12" stroke="#CF142B" strokeWidth="1.2" />
          <circle cx="6" cy="12" r="1.4" fill="#FFFFFF" />
          <circle cx="18" cy="3.2" r="0.8" fill="#FFFFFF" />
          <circle cx="20.6" cy="6.2" r="0.8" fill="#FFFFFF" />
          <circle cx="18" cy="12.6" r="0.8" fill="#FFFFFF" />
          <circle cx="15.4" cy="6.8" r="0.8" fill="#FFFFFF" />
          <circle cx="19.3" cy="8.8" r="0.5" fill="#FFFFFF" />
        </svg>
      </span>
    );
  }
  if (code === 'canada' || code === 'ca') {
    return (
      <span title="Canada" className="inline-flex h-5 w-7 shrink-0 overflow-hidden rounded-[2px] ring-1 ring-white/15">
        <svg viewBox="0 0 24 16" className="h-full w-full" aria-hidden="true">
          <rect width="6" height="16" x="0" fill="#D80621" />
          <rect width="12" height="16" x="6" fill="#FFFFFF" />
          <rect width="6" height="16" x="18" fill="#D80621" />
          <path
            d="M12 3.2 L12.9 5.6 L14.4 5 L13.8 7.5 L16 6.8 L15.5 8 L16.5 8.8 L14.3 9.7 L14.7 10.9 L12.4 10.5 L12.4 12.8 H11.6 L11.6 10.5 L9.3 10.9 L9.7 9.7 L7.5 8.8 L8.5 8 L8 6.8 L10.2 7.5 L9.6 5 L11.1 5.6 Z"
            fill="#D80621"
          />
        </svg>
      </span>
    );
  }
  return (
    <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300 ring-1 ring-white/10">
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
  const [nodeOffsets, setNodeOffsets] = useState<Record<string, { x: number; y: number }>>({});
  const [draggingCardKey, setDraggingCardKey] = useState<string | null>(null);
  const [wireDrag, setWireDrag] = useState<WireDragState | null>(null);
  const [savingGuildId, setSavingGuildId] = useState<string | null>(null);
  const [hoveredOverrideLineId, setHoveredOverrideLineId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err' | 'warn'; text: string } | null>(null);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const deviceRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const serverRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const panDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const cardDragRef = useRef<{
    key: string;
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const suppressServerClickRef = useRef<string | null>(null);

  const loadPlayground = useCallback((force: boolean) => {
    return fetchCached<PlaygroundResponse>('/stats/playground', { force, ttlMs: 4000 })
      .then((res) => {
        setData(res);
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (!getCached<PlaygroundResponse>('/stats/playground')) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load playground status.');
        }
      });
  }, []);

  const nodes = useMemo(() => data?.nodes ?? [], [data?.nodes]);
  const servers = useMemo(() => data?.servers ?? [], [data?.servers]);
  const device = data?.device;
  const viewerCountry = data?.viewer_country ?? null;

  const nodesByName = useMemo(() => {
    const map = new Map<string, PlaygroundNode>();
    for (const n of nodes) map.set(n.name, n);
    return map;
  }, [nodes]);

  const serversById = useMemo(() => {
    const map = new Map<string, PlaygroundServer>();
    for (const s of servers) map.set(s.discord_guild_id, s);
    return map;
  }, [servers]);

  const applyOverride = useCallback(async (guildId: string, nodeName: string | null) => {
    setSavingGuildId(guildId);
    try {
      const res = await api.put<OverrideResponse>('/stats/playground/override', {
        guild_id: guildId,
        node_name: nodeName,
      });
      setToast({ kind: 'ok', text: res.message });
      await loadPlayground(true);
    } catch (err: unknown) {
      setToast({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Could not update routing override.',
      });
    } finally {
      setSavingGuildId(null);
    }
  }, [loadPlayground]);

  const recomputeLines = useCallback((nodeList: PlaygroundNode[], serverList: PlaygroundServer[]) => {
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

    for (const node of nodeList) {
      const nodeEl = nodeRefs.current[node.name];
      if (!nodeEl) continue;
      const nRect = nodeEl.getBoundingClientRect();
      const endX = nRect.left - sRect.left + nRect.width / 2;
      const endY = nRect.top - sRect.top;
      nextLines.push({
        id: `hub-${node.name}`,
        path: buildOrthogonalPath(hubX, hubY, endX, endY),
        variant: node.connected ? 'mesh' : 'mesh-offline',
      });
    }

    for (const srv of serverList) {
      const srvEl = serverRefs.current[srv.discord_guild_id];
      if (!srvEl) continue;
      const srvRect = srvEl.getBoundingClientRect();
      const endX = srvRect.left - sRect.left + srvRect.width / 2;
      const endY = srvRect.top - sRect.top;

      let sourceNodeName: string | null = null;
      if (srv.is_streaming || srv.is_paused) {
        sourceNodeName = srv.assigned_node || srv.override_node || srv.recommended_node;
      } else {
        sourceNodeName = srv.override_node || srv.assigned_node || srv.recommended_node;
      }

      if (!sourceNodeName || nodeList.length === 0) continue;
      const sourceEl = nodeRefs.current[sourceNodeName];
      if (!sourceEl) continue;
      const srcRect = sourceEl.getBoundingClientRect();
      const startX = srcRect.left - sRect.left + srcRect.width / 2;
      const startY = srcRect.bottom - sRect.top;

      const variant: ConnectorLine['variant'] = srv.is_streaming
        ? 'streaming'
        : srv.is_paused
          ? 'paused'
          : srv.override_node && !srv.override_fallback_active
            ? 'pinned'
            : 'idle';

      nextLines.push({
        id: `srv-${srv.discord_guild_id}`,
        path: buildOrthogonalPath(startX, startY, endX, endY),
        variant,
        midX: (startX + endX) / 2,
        midY: (startY + endY) / 2,
        overrideGuildId: srv.override_node ? srv.discord_guild_id : null,
      });
    }

    setLines(nextLines);
  }, []);

  // Begin dragging a wire from a Node bottom port or Server top port
  const startWireDrag = useCallback((
    e: React.PointerEvent<HTMLButtonElement>,
    kind: 'from-node' | 'from-server',
    sourceId: string
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const stageEl = stageRef.current;
    if (!stageEl) return;
    const sRect = stageEl.getBoundingClientRect();
    const pRect = e.currentTarget.getBoundingClientRect();
    const startX = pRect.left - sRect.left + pRect.width / 2;
    const startY = pRect.top - sRect.top + pRect.height / 2;
    const currX = e.clientX - sRect.left;
    const currY = e.clientY - sRect.top;

    e.currentTarget.setPointerCapture(e.pointerId);
    setWireDrag({
      pointerId: e.pointerId,
      kind,
      sourceId,
      startX,
      startY,
      currX,
      currY,
      hoverNodeId: null,
      hoverServerId: null,
      blockedReason: null,
    });
  }, []);

  const moveWireDrag = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    setWireDrag((prev) => {
      if (!prev || prev.pointerId !== e.pointerId) return prev;
      const stageEl = stageRef.current;
      if (!stageEl) return prev;
      const sRect = stageEl.getBoundingClientRect();
      const currX = e.clientX - sRect.left;
      const currY = e.clientY - sRect.top;

      let hoverNodeId: string | null = null;
      let hoverServerId: string | null = null;
      let blockedReason: string | null = null;

      const els = document.elementsFromPoint(e.clientX, e.clientY);
      if (prev.kind === 'from-node') {
        for (const el of els) {
          const hit = (el as HTMLElement).closest?.('[data-server-drop]') as HTMLElement | null;
          if (hit?.dataset.serverDrop) {
            hoverServerId = hit.dataset.serverDrop;
            break;
          }
        }
        const sourceNode = nodesByName.get(prev.sourceId);
        if (sourceNode && !sourceNode.override_allowed) {
          blockedReason = sourceNode.override_block_reason || 'Blocked by guardrails';
        }
      } else {
        for (const el of els) {
          const hit = (el as HTMLElement).closest?.('[data-node-drop]') as HTMLElement | null;
          if (hit?.dataset.nodeDrop) {
            hoverNodeId = hit.dataset.nodeDrop;
            break;
          }
        }
        if (hoverNodeId) {
          const targetNode = nodesByName.get(hoverNodeId);
          const srcServer = serversById.get(prev.sourceId);
          const alreadyPinned = srcServer?.override_node === hoverNodeId;
          if (targetNode && !targetNode.override_allowed && !alreadyPinned) {
            blockedReason = targetNode.override_block_reason || 'Blocked by guardrails';
          }
        }
      }

      return { ...prev, currX, currY, hoverNodeId, hoverServerId, blockedReason };
    });
  }, [nodesByName, serversById]);

  const finishWireDrag = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    const drag = wireDrag;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setWireDrag(null);

    if (drag.kind === 'from-node') {
      if (!drag.hoverServerId) return;
      const sourceNode = nodesByName.get(drag.sourceId);
      const targetServer = serversById.get(drag.hoverServerId);
      if (sourceNode && !sourceNode.override_allowed && targetServer?.override_node !== sourceNode.name) {
        setToast({
          kind: 'warn',
          text: `${formatNodeTitle(sourceNode.label)} blocked by guardrails: ${sourceNode.override_block_reason || 'high load'}.`,
        });
        return;
      }
      void applyOverride(drag.hoverServerId, drag.sourceId);
    } else {
      const srcServer = serversById.get(drag.sourceId);
      if (!drag.hoverNodeId) {
        // Dropping a pinned server wire into empty space resets it back to Auto
        if (srcServer?.override_node) {
          void applyOverride(drag.sourceId, null);
        }
        return;
      }
      const targetNode = nodesByName.get(drag.hoverNodeId);
      if (targetNode && !targetNode.override_allowed && srcServer?.override_node !== targetNode.name) {
        setToast({
          kind: 'warn',
          text: `${formatNodeTitle(targetNode.label)} blocked by guardrails: ${targetNode.override_block_reason || 'high load'}.`,
        });
        return;
      }
      if (srcServer?.override_node === drag.hoverNodeId) return;
      void applyOverride(drag.sourceId, drag.hoverNodeId);
    }
  }, [wireDrag, nodesByName, serversById, applyOverride]);

  const handleCanvasPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || wireDrag) return;
    if ((e.target as HTMLElement).closest('[data-playground-node]')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    panDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    setIsPanning(true);
  }, [pan.x, pan.y, wireDrag]);

  const handleCanvasPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    setPan({
      x: drag.originX + (e.clientX - drag.startX),
      y: drag.originY + (e.clientY - drag.startY),
    });
  }, []);

  const endCanvasPan = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = panDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    panDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setIsPanning(false);
  }, []);

  const handleCardPointerDown = useCallback((
    e: React.PointerEvent<HTMLDivElement>,
    key: string
  ) => {
    if (e.button !== 0 || wireDrag) return;
    const target = e.target as HTMLElement;
    if (target.closest('[data-port-control]') || target.closest('[data-unpin-control]')) return;
    e.stopPropagation();
    const origin = nodeOffsets[key] ?? { x: 0, y: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
    cardDragRef.current = {
      key,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: origin.x,
      originY: origin.y,
      moved: false,
    };
    setDraggingCardKey(key);
  }, [nodeOffsets, wireDrag]);

  const handleCardPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = cardDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 4) {
      drag.moved = true;
    }
    if (!drag.moved) return;
    setNodeOffsets((prev) => ({
      ...prev,
      [drag.key]: { x: drag.originX + dx, y: drag.originY + dy },
    }));
  }, []);

  const handleCardPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = cardDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    cardDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDraggingCardKey(null);
    if (drag.moved && drag.key.startsWith('server:')) {
      suppressServerClickRef.current = drag.key.slice('server:'.length);
      setTimeout(() => {
        if (suppressServerClickRef.current === drag.key.slice('server:'.length)) {
          suppressServerClickRef.current = null;
        }
      }, 150);
    }
  }, []);

  useEffect(() => {
    const rafId = requestAnimationFrame(() => recomputeLines(nodes, servers));
    return () => cancelAnimationFrame(rafId);
  }, [nodeOffsets, nodes, servers, recomputeLines]);

  useEffect(() => {
    let active = true;
    const tick = (force: boolean) => {
      if (!active) return;
      void loadPlayground(force);
    };
    tick(false);
    const interval = setInterval(() => tick(true), 5000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [loadPlayground]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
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
  }, [nodes, servers, recomputeLines]);

  const previewPath = wireDrag
    ? buildBezierPreview(wireDrag.startX, wireDrag.startY, wireDrag.currX, wireDrag.currY)
    : null;
  const previewBlocked = Boolean(wireDrag?.blockedReason);
  const hasCustomLayout = pan.x !== 0 || pan.y !== 0 || Object.keys(nodeOffsets).length > 0;

  return (
    <div className="absolute top-2 bottom-2 left-2 right-2 flex justify-center pointer-events-none animate-fade-in">
      <div
        className="relative flex w-full h-full pointer-events-auto flex-col overflow-hidden rounded-lg border border-zinc-800/70 bg-zinc-950 text-zinc-100"
        style={{
          backgroundImage: [
            'radial-gradient(ellipse 55% 32% at 50% 0%, rgba(245, 158, 11, 0.06), transparent 70%)',
            'radial-gradient(rgba(255, 255, 255, 0.065) 1px, transparent 1px)',
          ].join(', '),
          backgroundSize: '100% 100%, 24px 24px',
          backgroundPosition: `0 0, ${pan.x}px ${pan.y}px`,
        }}
      >
        <style>{`
          @keyframes beehiveStreamFlow {
            from { stroke-dashoffset: 22; }
            to { stroke-dashoffset: 0; }
          }
          .stream-dash {
            animation: beehiveStreamFlow 1s linear infinite;
          }
        `}</style>

        {/* Reset Card Positions Button */}
        <button
          type="button"
          onClick={() => {
            setNodeOffsets({});
            setPan({ x: 0, y: 0 });
          }}
          disabled={!hasCustomLayout}
          title="Reset all card positions and pan to default"
          className={`absolute top-3.5 right-4 z-20 inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium backdrop-blur-md transition ${hasCustomLayout
              ? 'border-zinc-700 bg-zinc-900/90 text-zinc-200 hover:border-amber-500/50 hover:text-amber-300 cursor-pointer'
              : 'border-zinc-800/80 bg-zinc-900/60 text-zinc-600 cursor-default'
            }`}
        >
          <svg viewBox="0 0 16 16" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9L2.5 5.5" />
            <path d="M2.5 2.5v3h3" />
          </svg>
          <span>Reset layout</span>
        </button>

        {/* Transient Guardrail / Override Toast */}
        {toast && (
          <div className="pointer-events-none absolute bottom-24 left-1/2 z-40 -translate-x-1/2 max-w-md px-4">
            <div
              className={`rounded-xl border px-3.5 py-2 text-xs backdrop-blur-md shadow-2xl ${toast.kind === 'ok'
                ? 'border-amber-500/30 bg-zinc-900/95 text-amber-200'
                : toast.kind === 'warn'
                  ? 'border-amber-500/40 bg-amber-950/80 text-amber-200'
                  : 'border-red-500/35 bg-red-950/80 text-red-200'
                }`}
            >
              {toast.text}
            </div>
          </div>
        )}

        {/* Interactive Node Canvas */}
        <div
          ref={canvasRef}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={endCanvasPan}
          onPointerCancel={endCanvasPan}
          className={`relative flex flex-1 min-h-0 flex-col items-center justify-center overflow-hidden touch-none px-6 pb-28 pt-10 ${wireDrag
            ? 'cursor-crosshair select-none'
            : isPanning
              ? 'cursor-grabbing select-none'
              : 'cursor-grab'
            }`}
        >
          <div
            ref={stageRef}
            className="relative flex w-full max-w-6xl flex-col items-center"
            style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0)` }}
          >
            {/* SVG Connector Overlay (Visual) */}
            <svg
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
            >
              <defs>
                <filter id="amber-stream-glow" x="-20%" y="-20%" width="140%" height="140%">
                  <feGaussianBlur stdDeviation="1.6" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>
              {lines.map((line) => {
                if (line.variant === 'idle') {
                  return (
                    <path
                      key={line.id}
                      d={line.path}
                      fill="none"
                      stroke="rgba(161, 161, 170, 0.18)"
                      strokeWidth={1.25}
                      strokeLinecap="round"
                      strokeDasharray="3 6"
                    />
                  );
                }
                if (line.variant === 'pinned') {
                  return (
                    <path
                      key={line.id}
                      d={line.path}
                      fill="none"
                      stroke={hoveredOverrideLineId === line.id ? 'rgba(248, 113, 113, 0.7)' : 'rgba(245, 158, 11, 0.5)'}
                      strokeWidth={hoveredOverrideLineId === line.id ? 2 : 1.5}
                      strokeLinecap="round"
                      strokeDasharray="4 5"
                    />
                  );
                }
                if (line.variant === 'paused') {
                  return (
                    <path
                      key={line.id}
                      d={line.path}
                      fill="none"
                      stroke="rgba(245, 158, 11, 0.32)"
                      strokeWidth={1.25}
                      strokeLinecap="round"
                      strokeDasharray="4 6"
                    />
                  );
                }
                if (line.variant === 'mesh-offline') {
                  return (
                    <path
                      key={line.id}
                      d={line.path}
                      fill="none"
                      stroke="rgba(113, 113, 122, 0.18)"
                      strokeWidth={1.25}
                      strokeLinecap="round"
                      strokeDasharray="3 6"
                    />
                  );
                }
                if (line.variant === 'mesh') {
                  return (
                    <path
                      key={line.id}
                      d={line.path}
                      fill="none"
                      stroke="rgba(113, 113, 122, 0.38)"
                      strokeWidth={1.25}
                    />
                  );
                }
                return (
                  <g key={line.id}>
                    <path
                      d={line.path}
                      fill="none"
                      stroke="rgba(245, 158, 11, 0.18)"
                      strokeWidth={1.75}
                    />
                    <path
                      d={line.path}
                      fill="none"
                      stroke="#fbbf24"
                      strokeWidth={2}
                      strokeLinecap="round"
                      strokeDasharray="3 8"
                      filter="url(#amber-stream-glow)"
                      className="stream-dash"
                    />
                  </g>
                );
              })}

              {/* Interactive Drag-to-Wire Preview */}
              {previewPath && wireDrag && (
                <g>
                  <path
                    d={previewPath}
                    fill="none"
                    stroke={previewBlocked ? 'rgba(248, 113, 113, 0.75)' : 'rgba(251, 191, 36, 0.9)'}
                    strokeWidth={2.25}
                    strokeLinecap="round"
                    strokeDasharray="5 5"
                  />
                  <circle
                    cx={wireDrag.currX}
                    cy={wireDrag.currY}
                    r={4.5}
                    fill={previewBlocked ? '#f87171' : '#fbbf24'}
                  />
                </g>
              )}
            </svg>

            {/* Interactive Hit-Target Layer for Override Lines (above card wrapper) */}
            {!wireDrag && lines.some((l) => Boolean(l.overrideGuildId)) && (
              <svg
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-20 h-full w-full overflow-visible"
              >
                {lines.map((line) => {
                  if (!line.overrideGuildId) return null;
                  return (
                    <path
                      key={`hit-${line.id}`}
                      d={line.path}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={22}
                      pointerEvents="stroke"
                      className="cursor-pointer"
                      onMouseEnter={() => setHoveredOverrideLineId(line.id)}
                      onMouseLeave={() => setHoveredOverrideLineId((prev) => (prev === line.id ? null : prev))}
                    />
                  );
                })}
              </svg>
            )}

            {/* Hover Delete Button on Override Lines */}
            {lines.map((line) => {
              if (!line.overrideGuildId || line.midX === undefined || line.midY === undefined) return null;
              if (hoveredOverrideLineId !== line.id) return null;
              const isBusy = savingGuildId === line.overrideGuildId;
              return (
                <button
                  key={`del-${line.id}`}
                  type="button"
                  data-playground-node
                  disabled={isBusy}
                  title="Remove manual override (reset to Auto)"
                  aria-label="Remove manual override"
                  onMouseEnter={() => setHoveredOverrideLineId(line.id)}
                  onMouseLeave={() => setHoveredOverrideLineId((prev) => (prev === line.id ? null : prev))}
                  onClick={(e) => {
                    e.stopPropagation();
                    setHoveredOverrideLineId(null);
                    void applyOverride(line.overrideGuildId!, null);
                  }}
                  style={{
                    left: line.midX,
                    top: line.midY,
                  }}
                  className="absolute z-40 flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-md border border-red-500/60 bg-zinc-950 text-red-300 shadow-lg ring-4 ring-zinc-950 transition hover:border-red-400 hover:bg-red-950 hover:text-red-200 cursor-pointer disabled:opacity-50"
                >
                  <svg viewBox="0 0 16 16" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M2.5 4h11" />
                    <path d="M6 4V2.8A.8.8 0 0 1 6.8 2h2.4a.8.8 0 0 1 .8.8V4" />
                    <path d="M4.5 4l.6 9a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-9" />
                  </svg>
                </button>
              );
            })}

            {/* Cursor Guardrail Hint while dragging */}
            {wireDrag && (wireDrag.blockedReason || (wireDrag.kind === 'from-server' && !wireDrag.hoverNodeId && serversById.get(wireDrag.sourceId)?.override_node)) && (
              <div
                className={`pointer-events-none absolute z-40 rounded-lg border px-2 py-1 text-[10px] font-medium whitespace-nowrap backdrop-blur-md shadow-xl ${wireDrag.blockedReason
                  ? 'border-red-500/40 bg-zinc-950/95 text-red-300'
                  : 'border-zinc-700 bg-zinc-950/95 text-zinc-300'
                  }`}
                style={{
                  left: wireDrag.currX + 14,
                  top: wireDrag.currY - 10,
                }}
              >
                {wireDrag.blockedReason || 'Release to reset to Auto'}
              </div>
            )}

            {loadError && !device ? (
              <div className="relative z-10 rounded-xl border border-red-500/20 bg-red-500/10 px-5 py-3 text-sm text-red-200">
                {loadError}
              </div>
            ) : !device ? (
              <div className="relative z-10 flex items-center text-sm text-zinc-400">
                <Icon name="loader" className="mr-2 h-4 w-4 animate-spin text-amber-400" />
                Loading topology...
              </div>
            ) : (
              <div className="relative z-10 flex w-full flex-col items-center gap-24">
                {/* Tier 1: Routing Engine */}
                <div
                  ref={deviceRef}
                  data-playground-node
                  className="relative w-full max-w-[280px] cursor-default rounded-md border border-zinc-800 bg-zinc-900/90 backdrop-blur-md shadow-[inset_0_1px_0_rgba(255,255,255,0.04),0_12px_40px_rgba(0,0,0,0.45)]"
                >
                  <div className="flex items-center gap-3.5 px-4 py-3.5">
                    <BrandMark className="h-10 w-10 shrink-0 rounded-xl shadow-lg shadow-amber-500/15" />
                    <div className="min-w-0">
                      <h2 className="truncate text-sm font-semibold text-zinc-100">
                        Routing Engine
                      </h2>
                      <p className="truncate text-[11px] text-zinc-400 mt-0.5">
                        Dynamic node router
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t border-zinc-800/80 px-4 py-2 text-[11px] tabular-nums">
                    <span className="font-mono text-zinc-400">
                      {nodes.filter((n) => n.connected).length}/{nodes.length} nodes
                    </span>
                    <span className={`font-medium ${device.active_streams > 0 ? 'text-amber-400' : 'text-zinc-500'}`}>
                      {device.active_streams}/{device.total_servers} live
                    </span>
                  </div>

                  <span className="absolute -bottom-[5px] left-1/2 h-2.5 w-2.5 -translate-x-1/2 rounded-full border border-zinc-600 bg-zinc-950" />
                </div>

                {/* Tier 2: Audio Nodes */}
                {nodes.length > 0 && (
                  <div className="flex flex-wrap items-stretch justify-center gap-7">
                    {nodes.map((node) => {
                      const isWireTarget = wireDrag?.kind === 'from-server' && wireDrag.hoverNodeId === node.name;
                      const isWireSource = wireDrag?.kind === 'from-node' && wireDrag.sourceId === node.name;
                      const targetBlocked = isWireTarget && Boolean(wireDrag?.blockedReason);
                      const cardKey = `node:${node.name}`;
                      const offset = nodeOffsets[cardKey] ?? { x: 0, y: 0 };
                      const isDraggingThis = draggingCardKey === cardKey;
                      const latencyLabel = node.client_rtt_ms !== null
                        ? `${node.client_rtt_estimated ? '~' : ''}${Math.round(node.client_rtt_ms)}ms`
                        : '—';
                      const latencyTitle = node.client_rtt_estimated
                        ? `Estimated latency from your region (${viewerCountry || node.region.toUpperCase()}) using measured inter-datacenter RTT`
                        : 'Latency from Hub';

                      return (
                        <div
                          key={node.name}
                          data-playground-node
                          data-node-drop={node.name}
                          ref={(el) => {
                            nodeRefs.current[node.name] = el;
                          }}
                          onPointerDown={(e) => handleCardPointerDown(e, cardKey)}
                          onPointerMove={handleCardPointerMove}
                          onPointerUp={handleCardPointerUp}
                          onPointerCancel={handleCardPointerUp}
                          style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` }}
                          className={`group relative flex w-[224px] flex-col rounded-md border bg-zinc-900/90 text-left backdrop-blur-md transition-[border-color,box-shadow,opacity] duration-150 shadow-[inset_0_1px_0_rgba(255,255,255,0.035),0_8px_28px_rgba(0,0,0,0.35)] touch-none select-none ${isDraggingThis ? 'z-30 cursor-grabbing' : 'cursor-grab'} ${targetBlocked
                            ? 'border-red-500/60 ring-1 ring-red-500/30'
                            : isWireTarget || isWireSource
                              ? 'border-amber-400/70 ring-1 ring-amber-400/30 shadow-[0_0_24px_rgba(245,158,11,0.12)]'
                              : node.yt_blocked
                                ? 'border-amber-500/40'
                                : node.connected
                                  ? 'border-zinc-800 hover:border-zinc-700'
                                  : 'border-zinc-800/60 opacity-60'
                            }`}
                        >
                          {/* Top passive socket */}
                          <span
                            className={`absolute -top-[5px] left-1/2 h-2.5 w-2.5 -translate-x-1/2 rounded-full border bg-zinc-950 ${node.yt_blocked
                              ? 'border-amber-500/70'
                              : node.connected
                                ? 'border-zinc-600'
                                : 'border-zinc-700'
                              }`}
                          />

                          <div className="flex items-start justify-between gap-2 p-3.5">
                            <div className="min-w-0">
                              <p className="truncate text-[13px] font-semibold text-zinc-100">
                                {formatNodeTitle(node.label)}
                              </p>
                              <p className="truncate text-[11px] text-zinc-400 mt-1">
                                {node.location}
                              </p>
                              <span className="mt-2 inline-block rounded bg-zinc-950/70 px-2 py-0.5 font-mono text-[11px] text-zinc-300 ring-1 ring-zinc-800">
                                {formatDataCenter(node.data_center)}
                              </span>
                            </div>
                            <CountryBadge country={node.country} />
                          </div>

                          <div className="mt-auto flex items-center justify-between gap-2 border-t border-zinc-800/80 px-3.5 py-2 text-[10px] tabular-nums">
                            <span title={latencyTitle} className="font-mono text-zinc-400">
                              {latencyLabel}
                            </span>
                            <span
                              title={node.override_block_reason ? `Override blocked: ${node.override_block_reason}` : `Override cap: ${node.override_cap}/${node.max_players}`}
                              className={
                                node.yt_blocked
                                  ? 'font-medium text-amber-400'
                                  : !node.connected
                                    ? 'text-zinc-600'
                                    : !node.override_allowed
                                      ? 'font-medium text-zinc-400'
                                      : 'font-medium text-zinc-200'
                              }
                            >
                              {node.yt_blocked ? 'YT limit' : node.connected ? `score ${Math.round(node.score)}` : 'offline'}
                            </span>
                          </div>

                          {/* Bottom interactive drag-to-wire socket */}
                          <button
                            type="button"
                            data-port-control
                            aria-label={`Drag to route a server to ${formatNodeTitle(node.label)}`}
                            title={
                              node.override_allowed
                                ? `Drag onto a Discord server to pin it to ${formatNodeTitle(node.label)}`
                                : `Guardrail: ${node.override_block_reason || 'Unavailable'}`
                            }
                            onPointerDown={(e) => startWireDrag(e, 'from-node', node.name)}
                            onPointerMove={moveWireDrag}
                            onPointerUp={finishWireDrag}
                            onPointerCancel={finishWireDrag}
                            className="group/port absolute -bottom-3 left-1/2 z-20 flex h-6 w-6 -translate-x-1/2 cursor-crosshair items-center justify-center rounded-full touch-none"
                          >
                            <span
                              className={`h-2.5 w-2.5 rounded-full border transition-transform duration-150 group-hover/port:scale-125 ${!node.connected
                                ? 'border-zinc-700 bg-zinc-950'
                                : !node.override_allowed
                                  ? 'border-red-500/70 bg-zinc-950'
                                  : isWireSource || isWireTarget
                                    ? 'border-amber-400 bg-amber-400 scale-125'
                                    : 'border-zinc-600 bg-zinc-950 group-hover/port:border-amber-400 group-hover/port:bg-amber-400/20'
                                }`}
                            />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Tier 3: Discord Servers */}
                {servers.length > 0 ? (
                  <div className="flex flex-wrap items-stretch justify-center gap-8">
                    {servers.map((srv) => {
                      const isWireTarget = wireDrag?.kind === 'from-node' && wireDrag.hoverServerId === srv.discord_guild_id;
                      const isWireSource = wireDrag?.kind === 'from-server' && wireDrag.sourceId === srv.discord_guild_id;
                      const targetBlocked = isWireTarget && Boolean(wireDrag?.blockedReason);
                      const isBusy = savingGuildId === srv.discord_guild_id;
                      const ttlLabel = srv.override_node ? formatTtl(srv.override_ttl_s) : null;
                      const cardKey = `server:${srv.discord_guild_id}`;
                      const offset = nodeOffsets[cardKey] ?? { x: 0, y: 0 };
                      const isDraggingThis = draggingCardKey === cardKey;

                      return (
                        <div
                          key={srv.discord_guild_id}
                          data-playground-node
                          data-server-drop={srv.discord_guild_id}
                          ref={(el) => {
                            serverRefs.current[srv.discord_guild_id] = el;
                          }}
                          onPointerDown={(e) => handleCardPointerDown(e, cardKey)}
                          onPointerMove={handleCardPointerMove}
                          onPointerUp={handleCardPointerUp}
                          onPointerCancel={handleCardPointerUp}
                          style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` }}
                          className={`group relative flex w-[244px] flex-col rounded-md border bg-zinc-900/90 text-left backdrop-blur-md transition-[border-color,box-shadow] duration-150 shadow-[inset_0_1px_0_rgba(255,255,255,0.035),0_8px_28px_rgba(0,0,0,0.35)] touch-none select-none ${isDraggingThis ? 'z-30 cursor-grabbing' : 'cursor-grab'} ${targetBlocked
                            ? 'border-red-500/60 ring-1 ring-red-500/30'
                            : isWireTarget || isWireSource
                              ? 'border-amber-400/75 ring-1 ring-amber-400/30 shadow-[0_0_24px_rgba(245,158,11,0.14)]'
                              : srv.is_streaming
                                ? 'border-amber-500/45 shadow-[0_8px_30px_rgba(245,158,11,0.09)]'
                                : srv.is_paused
                                  ? 'border-amber-500/25'
                                  : 'border-zinc-800 hover:border-zinc-700'
                            }`}
                        >
                          {/* Top interactive drag-to-wire socket */}
                          <button
                            type="button"
                            data-port-control
                            aria-label={`Drag to rewire ${srv.name} to an audio node`}
                            title={
                              srv.override_node
                                ? `Drag to rewire ${srv.name}, or drop on empty canvas to reset to Auto`
                                : `Drag up to an audio node to pin ${srv.name}`
                            }
                            onPointerDown={(e) => startWireDrag(e, 'from-server', srv.discord_guild_id)}
                            onPointerMove={moveWireDrag}
                            onPointerUp={finishWireDrag}
                            onPointerCancel={finishWireDrag}
                            className="group/port absolute -top-3 left-1/2 z-20 flex h-6 w-6 -translate-x-1/2 cursor-crosshair items-center justify-center rounded-full touch-none"
                          >
                            <span
                              className={`h-2.5 w-2.5 rounded-full border transition-transform duration-150 group-hover/port:scale-125 ${isWireSource || isWireTarget
                                ? 'border-amber-400 bg-amber-400 scale-125'
                                : srv.is_streaming
                                  ? 'border-amber-400 bg-amber-400/30 group-hover/port:bg-amber-400'
                                  : srv.override_node
                                    ? 'border-amber-500/70 bg-zinc-950 group-hover/port:bg-amber-400/20'
                                    : 'border-zinc-600 bg-zinc-950 group-hover/port:border-amber-400 group-hover/port:bg-amber-400/20'
                                }`}
                            />
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              if (suppressServerClickRef.current === srv.discord_guild_id) {
                                suppressServerClickRef.current = null;
                                return;
                              }
                              setSelectedGuild(srv.discord_guild_id);
                              router.push('/');
                            }}
                            className="flex items-center gap-3 p-3.5 text-left cursor-inherit rounded-t-md transition hover:bg-zinc-800/40"
                          >
                            <div className="relative flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-zinc-800 ring-1 ring-white/10">
                              {srv.icon_url ? (
                                <FallbackImage
                                  src={srv.icon_url}
                                  alt={srv.name}
                                  className="object-cover"
                                  sizes="36px"
                                />
                              ) : (
                                <BrandMark className="h-9 w-9 rounded-xl" />
                              )}
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-[13px] font-semibold text-zinc-100 group-hover:text-amber-300 transition">
                                {srv.name}
                              </p>
                              <p className="text-[11px] text-zinc-500 capitalize">
                                {srv.role} · {srv.queue_length} queued
                              </p>
                            </div>
                          </button>

                          <div className="mt-auto flex items-center justify-between gap-2 border-t border-zinc-800/80 px-3.5 py-2 text-[11px]">
                            <div className="flex items-center gap-2 min-w-0">
                              {srv.is_streaming && (
                                <span className="flex h-3 items-end gap-[2px] shrink-0" aria-hidden="true">
                                  <span className="w-[2px] h-full rounded-full bg-amber-400 animate-wave" />
                                  <span className="w-[2px] h-full rounded-full bg-amber-400 animate-wave [animation-delay:0.18s]" />
                                  <span className="w-[2px] h-full rounded-full bg-amber-400 animate-wave [animation-delay:0.36s]" />
                                </span>
                              )}
                              <span
                                className={`truncate font-medium ${srv.is_streaming
                                  ? 'text-amber-300'
                                  : srv.is_paused
                                    ? 'text-amber-400/75'
                                    : 'text-zinc-500'
                                  }`}
                                title={srv.current_track_title || undefined}
                              >
                                {srv.is_streaming
                                  ? srv.current_track_title || 'Streaming'
                                  : srv.is_paused
                                    ? `Paused · ${srv.current_track_title || 'Track'}`
                                    : 'Idle'}
                              </span>
                            </div>

                            {srv.override_node && (
                              <button
                                type="button"
                                data-unpin-control
                                disabled={isBusy}
                                title={
                                  srv.override_fallback_active
                                    ? 'Guardrails bypassed this pin — click to reset to Auto'
                                    : `Pinned to ${srv.override_node}${ttlLabel ? ` (${ttlLabel} left)` : ''} — click to reset to Auto`
                                }
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void applyOverride(srv.discord_guild_id, null);
                                }}
                                className={`shrink-0 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition cursor-pointer disabled:opacity-50 ${srv.override_fallback_active
                                  ? 'bg-red-500/15 text-red-300 hover:bg-red-500/25'
                                  : 'bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
                                  }`}
                              >
                                <span>{srv.override_fallback_active ? 'Fallback' : 'Pinned'}</span>
                                <span aria-hidden="true" className="opacity-70">×</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="rounded-md border border-dashed border-zinc-800 bg-zinc-900/50 px-6 py-4 text-sm text-zinc-400">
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
