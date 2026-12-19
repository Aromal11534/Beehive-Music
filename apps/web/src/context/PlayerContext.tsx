'use client';

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api, getWsBase } from '@/lib/api';
import type { PlayerState } from '@/lib/types';
import { useGuilds } from '@/context/GuildContext';

type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';

interface PlayerContextType {
  state: PlayerState | null;
  connectionStatus: ConnectionStatus;
  connectionError: string | null;
  isDraggingRef: React.MutableRefObject<boolean>;
  getInterpolatedPosition: () => number;
  subscribePosition: (listener: (positionMs: number) => void) => () => void;
  sendCommand: (action: string, value?: string | number | boolean | Record<string, unknown>) => Promise<boolean>;
  commitSeek: (value: number) => Promise<boolean>;
  handleVolumeChange: (vol: number) => Promise<boolean>;
}

interface ConnectionState {
  guildId: string | null;
  status: ConnectionStatus;
  error: string | null;
}

interface CommandResult {
  type: 'command_result';
  request_id: string;
  ok: boolean;
  error?: string;
}

interface PendingCommand {
  resolve: (ok: boolean) => void;
  timeout: ReturnType<typeof setTimeout>;
}

const PlayerContext = createContext<PlayerContextType | undefined>(undefined);

function isCommandResult(value: unknown): value is CommandResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<CommandResult>;
  return result.type === 'command_result'
    && typeof result.request_id === 'string'
    && typeof result.ok === 'boolean';
}

export function PlayerProvider({ children }: { children: React.ReactNode }) {
  const [playerState, setPlayerState] = useState<PlayerState | null>(null);
  const [connection, setConnection] = useState<ConnectionState>({
    guildId: null,
    status: 'disconnected',
    error: null,
  });
  const { selectedGuild } = useGuilds();
  const wsRef = useRef<WebSocket | null>(null);
  const stateRef = useRef<PlayerState | null>(null);
  const positionRef = useRef(0);
  const lastUpdateRef = useRef(0);
  const isDraggingRef = useRef(false);
  const seekHoldRef = useRef<{ targetMs: number; expiresAt: number } | null>(null);
  const pauseSequenceRef = useRef(0);
  const positionListenersRef = useRef(new Set<(positionMs: number) => void>());
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef(0);
  const pendingCommandsRef = useRef(new Map<string, PendingCommand>());

  const state = playerState?.guild_id === selectedGuild ? playerState : null;

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const connectionStatus: ConnectionStatus = !selectedGuild
    ? 'disconnected'
    : connection.guildId === selectedGuild
      ? connection.status
      : 'connecting';
  const connectionError = connection.guildId === selectedGuild ? connection.error : null;

  const getInterpolatedPosition = useCallback(() => {
    const current = stateRef.current;
    if (!current) return 0;
    const duration = current.current_track?.duration_ms || current.current_track?.duration || 0;
    if (current.is_playing && !current.is_paused && !current.is_buffering && !isDraggingRef.current) {
      const elapsed = performance.now() - lastUpdateRef.current;
      const interpolated = positionRef.current + elapsed;
      return duration > 0 ? Math.min(interpolated, duration) : interpolated;
    }
    return duration > 0 ? Math.min(positionRef.current, duration) : positionRef.current;
  }, []);

  const notifyPositionListeners = useCallback((pos?: number) => {
    const nextPos = pos ?? getInterpolatedPosition();
    for (const listener of positionListenersRef.current) {
      listener(nextPos);
    }
  }, [getInterpolatedPosition]);

  const subscribePosition = useCallback((listener: (positionMs: number) => void) => {
    positionListenersRef.current.add(listener);
    listener(getInterpolatedPosition());
    return () => {
      positionListenersRef.current.delete(listener);
    };
  }, [getInterpolatedPosition]);

  useEffect(() => {
    if (!selectedGuild) return;

    let active = true;
    let unauthorizedRefreshAttempted = false;
    reconnectAttemptRef.current = 0;
    positionRef.current = 0;
    lastUpdateRef.current = performance.now();
    isDraggingRef.current = false;
    seekHoldRef.current = null;

    const clearPendingCommands = () => {
      for (const pending of pendingCommandsRef.current.values()) {
        clearTimeout(pending.timeout);
        pending.resolve(false);
      }
      pendingCommandsRef.current.clear();
    };

    const applyState = (data: PlayerState) => {
      if (!active || data.guild_id !== selectedGuild) return;

      const prevTrack = stateRef.current?.current_track;
      const nextTrack = data.current_track;
      const prevKey = prevTrack
        ? (prevTrack.queue_id || prevTrack.track_identifier || prevTrack.identifier || prevTrack.track_url || prevTrack.url || prevTrack.track_title || prevTrack.title || '')
        : '';
      const nextKey = nextTrack
        ? (nextTrack.queue_id || nextTrack.track_identifier || nextTrack.identifier || nextTrack.track_url || nextTrack.url || nextTrack.track_title || nextTrack.title || '')
        : '';
      if (prevKey !== nextKey) {
        seekHoldRef.current = null;
      }

      let effectivePos = data.position_ms || 0;
      const seekHold = seekHoldRef.current;
      if (seekHold) {
        const now = performance.now();
        if (now < seekHold.expiresAt && Math.abs(effectivePos - seekHold.targetMs) > 2500) {
          effectivePos = seekHold.targetMs;
        } else {
          seekHoldRef.current = null;
        }
      }

      const normalizedData = effectivePos === (data.position_ms || 0)
        ? data
        : { ...data, position_ms: effectivePos };

      stateRef.current = normalizedData;
      setPlayerState(normalizedData);
      positionRef.current = effectivePos;
      lastUpdateRef.current = performance.now();
      if (!isDraggingRef.current) {
        notifyPositionListeners(effectivePos);
      }
    };

    const scheduleReconnect = (connect: () => void) => {
      if (!active) return;
      const delay = Math.min(1000 * (2 ** reconnectAttemptRef.current), 30_000);
      reconnectAttemptRef.current += 1;
      reconnectTimeoutRef.current = setTimeout(connect, delay);
    };

    const connect = () => {
      if (!active) return;
      setConnection({ guildId: selectedGuild, status: 'connecting', error: null });

      const wsToken = localStorage.getItem('beehive_access_token') || '';
      let ws: WebSocket;
      try {
        ws = new WebSocket(`${getWsBase()}/player/ws/${selectedGuild}?token=${encodeURIComponent(wsToken)}`);
      } catch (error: unknown) {
        setConnection({
          guildId: selectedGuild,
          status: 'disconnected',
          error: error instanceof Error ? error.message : 'Unable to open the live player connection.',
        });
        scheduleReconnect(connect);
        return;
      }

      wsRef.current = ws;
      ws.onopen = () => {
        if (!active || wsRef.current !== ws) return;
        reconnectAttemptRef.current = 0;
        unauthorizedRefreshAttempted = false;
        setConnection({ guildId: selectedGuild, status: 'connected', error: null });
      };
      ws.onmessage = (event) => {
        if (!active || wsRef.current !== ws) return;
        try {
          const data: unknown = JSON.parse(event.data);
          if (isCommandResult(data)) {
            const pending = pendingCommandsRef.current.get(data.request_id);
            if (!pending) return;
            clearTimeout(pending.timeout);
            pendingCommandsRef.current.delete(data.request_id);
            pending.resolve(data.ok);
            setConnection({
              guildId: selectedGuild,
              status: 'connected',
              error: data.ok ? null : (data.error || 'Player command was rejected.'),
            });
            return;
          }
          applyState(data as PlayerState);
        } catch {
          setConnection({
            guildId: selectedGuild,
            status: 'connected',
            error: 'Received an invalid player update.',
          });
        }
      };
      ws.onerror = () => {
        if (!active || wsRef.current !== ws) return;
        setConnection({ guildId: selectedGuild, status: 'disconnected', error: 'Live player connection failed.' });
      };
      ws.onclose = (event) => {
        if (!active || wsRef.current !== ws) return;
        wsRef.current = null;
        clearPendingCommands();
        setConnection({ guildId: selectedGuild, status: 'disconnected', error: 'Live player connection closed.' });

        if (event.code === 4401) {
          if (unauthorizedRefreshAttempted) {
            setConnection({ guildId: selectedGuild, status: 'disconnected', error: 'Your player session is no longer authorized.' });
            return;
          }
          unauthorizedRefreshAttempted = true;
          void api.get<PlayerState>(`/player/${selectedGuild}`).then((data) => {
            applyState(data);
            scheduleReconnect(connect);
          }).catch((error: unknown) => {
            setConnection({
              guildId: selectedGuild,
              status: 'disconnected',
              error: error instanceof Error ? error.message : 'Your player session expired.',
            });
          });
          return;
        }

        scheduleReconnect(connect);
      };
    };

    void api.get<PlayerState>(`/player/${selectedGuild}`).then(applyState).catch((error: unknown) => {
      if (!active) return;
      setConnection({
        guildId: selectedGuild,
        status: 'connecting',
        error: error instanceof Error ? error.message : 'Unable to load player state.',
      });
    }).finally(() => {
      if (active) connect();
    });

    return () => {
      active = false;
      if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
      clearPendingCommands();
    };
  }, [selectedGuild, notifyPositionListeners]);

  const sendRawCommand = useCallback((
    action: string,
    value?: string | number | boolean | Record<string, unknown>
  ): Promise<boolean> => {
    const ws = wsRef.current;
    if (!selectedGuild || !ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve(false);
    }

    const requestId = typeof window !== 'undefined' && typeof window.crypto?.randomUUID === 'function'
      ? window.crypto.randomUUID()
      : (() => {
          const bytes = new Uint8Array(16);
          if (typeof window !== 'undefined' && typeof window.crypto?.getRandomValues === 'function') {
            window.crypto.getRandomValues(bytes);
          } else {
            for (let i = 0; i < 16; i += 1) {
              bytes[i] = Math.floor(Math.random() * 256);
            }
          }
          bytes[6] = (bytes[6] & 0x0f) | 0x40;
          bytes[8] = (bytes[8] & 0x3f) | 0x80;
          const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
          return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        })();
    const payload = typeof value === 'object' && value !== null && !Array.isArray(value)
      ? { action, ...value, request_id: requestId }
      : value !== undefined
        ? { action, value, request_id: requestId }
        : { action, request_id: requestId };

    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        pendingCommandsRef.current.delete(requestId);
        setConnection({
          guildId: selectedGuild,
          status: ws.readyState === WebSocket.OPEN ? 'connected' : 'disconnected',
          error: 'The music bot did not acknowledge the player command.',
        });
        resolve(false);
      }, 20_000);

      pendingCommandsRef.current.set(requestId, { resolve, timeout });
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        clearTimeout(timeout);
        pendingCommandsRef.current.delete(requestId);
        resolve(false);
      }
    });
  }, [selectedGuild]);

  const sendCommand = useCallback(async (
    action: string,
    value?: string | number | boolean | Record<string, unknown>
  ): Promise<boolean> => {
    if (action === 'pause' || action === 'resume') {
      const current = stateRef.current;
      if (!current) return sendRawCommand(action, value);

      const targetPaused = action === 'pause';
      const seq = ++pauseSequenceRef.current;
      const snapshotPos = getInterpolatedPosition();
      const prevPlaying = current.is_playing;
      const prevPaused = current.is_paused;

      positionRef.current = snapshotPos;
      lastUpdateRef.current = performance.now();
      const optimisticState = {
        ...current,
        is_playing: !targetPaused,
        is_paused: targetPaused,
        position_ms: snapshotPos,
      };
      stateRef.current = optimisticState;
      setPlayerState((prev) => (
        prev && prev.guild_id === selectedGuild
          ? { ...prev, is_playing: !targetPaused, is_paused: targetPaused, position_ms: snapshotPos }
          : prev
      ));
      notifyPositionListeners(snapshotPos);

      const ok = await sendRawCommand(action, value);
      if (!ok && pauseSequenceRef.current === seq) {
        setPlayerState((prev) => (
          prev && prev.guild_id === selectedGuild
            ? { ...prev, is_playing: prevPlaying, is_paused: prevPaused }
            : prev
        ));
      }
      return ok;
    }

    return sendRawCommand(action, value);
  }, [selectedGuild, getInterpolatedPosition, notifyPositionListeners, sendRawCommand]);

  const commitSeek = useCallback(async (value: number) => {
    isDraggingRef.current = false;
    positionRef.current = value;
    lastUpdateRef.current = performance.now();
    seekHoldRef.current = { targetMs: value, expiresAt: performance.now() + 2000 };
    setPlayerState((prev) => (
      prev && prev.guild_id === selectedGuild ? { ...prev, position_ms: value } : prev
    ));
    notifyPositionListeners(value);

    const accepted = await sendRawCommand('seek', value);
    if (!accepted) {
      seekHoldRef.current = null;
    }
    return accepted;
  }, [selectedGuild, notifyPositionListeners, sendRawCommand]);

  const handleVolumeChange = useCallback((vol: number) => sendRawCommand('volume', vol), [sendRawCommand]);

  return (
    <PlayerContext.Provider
      value={{
        state,
        connectionStatus,
        connectionError,
        isDraggingRef,
        getInterpolatedPosition,
        subscribePosition,
        sendCommand,
        commitSeek,
        handleVolumeChange,
      }}
    >
      {children}
    </PlayerContext.Provider>
  );
}

export function usePlaybackPosition(): number {
  const { state, isDraggingRef, getInterpolatedPosition, subscribePosition } = usePlayer();
  const [position, setPosition] = useState(() => getInterpolatedPosition());

  useEffect(() => {
    return subscribePosition((nextPos) => {
      setPosition(nextPos);
    });
  }, [subscribePosition]);

  useEffect(() => {
    if (!state?.is_playing || state.is_paused) {
      const rafId = requestAnimationFrame(() => {
        setPosition(getInterpolatedPosition());
      });
      return () => cancelAnimationFrame(rafId);
    }

    let rafId = 0;
    let lastPaint = 0;
    const tick = (now: number) => {
      if (!isDraggingRef.current && now - lastPaint >= 100) {
        lastPaint = now;
        setPosition(getInterpolatedPosition());
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [state?.is_playing, state?.is_paused, state?.current_track?.duration_ms, state?.current_track?.duration, isDraggingRef, getInterpolatedPosition]);

  return position;
}

export function usePlayer() {
  const context = useContext(PlayerContext);
  if (context === undefined) {
    throw new Error('usePlayer must be used within PlayerProvider');
  }
  return context;
}
