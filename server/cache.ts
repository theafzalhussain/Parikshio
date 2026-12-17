import Redis from 'ioredis';
import { config } from './config';

/**
 * Redis-backed cache with a transparent in-memory fallback so the platform
 * boots even when no Redis instance is reachable (local dev / sandbox).
 * Real deployments: set REDIS_URL and every read goes through Redis.
 */
type MemoryEntry = { value: string; expiresAt: number };

class CacheLayer {
  private client: Redis | null = null;
  private memory = new Map<string, MemoryEntry>();
  status: 'connected' | 'memory-fallback' | 'connecting' = 'connecting';
  hits = 0;
  misses = 0;

  async init(): Promise<void> {
    if (!config.redisUrl) {
      this.status = 'memory-fallback';
      return;
    }
    try {
      const client = new Redis(config.redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        connectTimeout: 2500,
        retryStrategy: () => null
      });
      client.on('error', () => {
        /* handled below */
      });
      client.on('end', () => {
        if (this.client !== client) return;
        this.client = null;
        this.status = 'memory-fallback';
        setTimeout(() => void this.init(), 30_000).unref();
      });
      await client.connect();
      await client.ping();
      this.client = client;
      this.status = 'connected';
    } catch {
      this.client = null;
      this.status = 'memory-fallback';
      setTimeout(() => void this.init(), 30_000).unref();
    }
  }

  async get<T>(key: string): Promise<T | null> {
    if (this.client) {
      try {
        const raw = await this.client.get(key);
        if (raw) this.hits++;
        else this.misses++;
        return raw ? (JSON.parse(raw) as T) : null;
      } catch {
        /* fall through to memory */
      }
    }
    const entry = this.memory.get(key);
    if (!entry || entry.expiresAt < Date.now()) {
      this.misses++;
      return null;
    }
    this.hits++;
    return JSON.parse(entry.value) as T;
  }

  async set(key: string, value: unknown, ttlSeconds = 5): Promise<void> {
    const raw = JSON.stringify(value);
    if (this.client) {
      try {
        await this.client.set(key, raw, 'EX', ttlSeconds);
        return;
      } catch {
        /* fall through */
      }
    }
    this.memory.set(key, { value: raw, expiresAt: Date.now() + ttlSeconds * 1000 });
    if (this.memory.size > 500) {
      const now = Date.now();
      for (const [k, v] of this.memory) if (v.expiresAt < now) this.memory.delete(k);
    }
  }

  async del(...keys: string[]): Promise<void> {
    if (this.client) {
      try {
        if (keys.length) await this.client.del(...keys);
      } catch {
        /* ignore */
      }
    }
    keys.forEach((k) => this.memory.delete(k));
  }

  async delPrefix(prefix: string): Promise<void> {
    if (this.client) {
      try {
        // SCAN walks the keyspace in small steps; KEYS would block Redis for
        // every client while it scanned every key in one go.
        let cursor = '0';
        do {
          const [next, keys] = await this.client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 200);
          cursor = next;
          if (keys.length) await this.client.del(...keys);
        } while (cursor !== '0');
      } catch {
        /* ignore */
      }
    }
    for (const k of [...this.memory.keys()]) if (k.startsWith(prefix)) this.memory.delete(k);
  }

  stats() {
    return {
      status: this.status,
      keys: this.memory.size,
      hits: this.hits,
      misses: this.misses
    };
  }
}

export const cache = new CacheLayer();
export const cacheKeys = {
  examState: (examId: string, studentId: string) => `axiom:exam:${examId}:state:${studentId}`,
  leaderboard: (examId: string) => `axiom:exam:${examId}:leaderboard`,
  analytics: (examId: string) => `axiom:exam:${examId}:analytics`,
  examPrefix: (examId: string) => `axiom:exam:${examId}:`
};
