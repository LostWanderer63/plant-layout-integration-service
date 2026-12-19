import { withMemoryBackup } from './fallback.ts';
import { createMemoryState } from './memory.ts';
import { createRedisState } from './redis.ts';
import type { SharedState } from './types.ts';

export type { EventBus, KeyValueStore, ProjectEvent, SharedState } from './types.ts';
export { createMemoryState } from './memory.ts';

// Redis when a URL is given (any number of replicas), with a memory backup for
// when Redis can't be reached; else process memory (one replica).
export async function createSharedState(options: {
  redisUrl?: string;
  prefix?: string;
  replicas?: number;         // while Redis is down, each replica takes 1 / replicas of each system's limit
  connectTimeoutMs?: number; // how long start-up waits for a slow Redis before going on without it
  retryMs?: number;          // after a failed Redis call, how long to use memory before trying again
  onError?: (message: string, err: unknown) => void;
}): Promise<SharedState> {
  if (!options.redisUrl) return createMemoryState();
  const redis = await createRedisState({
    url: options.redisUrl,
    prefix: options.prefix,
    connectTimeoutMs: options.connectTimeoutMs,
    onError: options.onError,
  });
  return withMemoryBackup(redis, { replicas: options.replicas ?? 2, retryMs: options.retryMs, onError: options.onError });
}
