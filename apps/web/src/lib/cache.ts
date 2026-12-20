'use client';

import { api } from '@/lib/api';

interface CacheEntry<T> {
  data: T;
  updatedAt: number;
}

const memoryCache = new Map<string, CacheEntry<unknown>>();
const inflightRequests = new Map<string, Promise<unknown>>();

export function getCached<T>(key: string): T | undefined {
  const entry = memoryCache.get(key);
  return entry ? (entry.data as T) : undefined;
}

export function setCached<T>(key: string, data: T): void {
  memoryCache.set(key, { data, updatedAt: Date.now() });
}

export function invalidateCache(prefix?: string): void {
  if (!prefix) {
    memoryCache.clear();
    return;
  }
  for (const key of memoryCache.keys()) {
    if (key.startsWith(prefix)) {
      memoryCache.delete(key);
    }
  }
}

export function fetchCached<T>(path: string, options?: { cacheKey?: string; force?: boolean; ttlMs?: number }): Promise<T> {
  const key = options?.cacheKey ?? path;
  const ttlMs = options?.ttlMs ?? 30_000;
  const existing = memoryCache.get(key);

  if (!options?.force && existing && Date.now() - existing.updatedAt < ttlMs) {
    return Promise.resolve(existing.data as T);
  }

  const inflight = inflightRequests.get(key);
  if (!options?.force && inflight) {
    return inflight as Promise<T>;
  }

  const promise = api.get<T>(path).then((data) => {
    setCached(key, data);
    return data;
  }).finally(() => {
    if (inflightRequests.get(key) === promise) {
      inflightRequests.delete(key);
    }
  });

  inflightRequests.set(key, promise);
  return promise;
}

export function prefetchApi<T>(path: string, ttlMs = 30_000): void {
  void fetchCached<T>(path, { ttlMs }).catch(() => {
    // Ignore speculative prefetch errors
  });
}
