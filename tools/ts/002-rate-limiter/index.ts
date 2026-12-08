const EPSILON = 1e-12;
const CEIL_EPSILON = 1e-9;

export interface RateLimitDecision {
  /** Whether the request is allowed under the rate limit. */
  allowed: boolean;
  /** Maximum configured limit or bucket capacity. */
  limit: number;
  /** Remaining whole requests or tokens available immediately. */
  remaining: number;
  /** Epoch timestamp (ms) when the limit or bucket is fully restored. */
  resetAt: number;
  /** Whole seconds to wait before retrying (`0` when allowed, `>= 1` when blocked). */
  retryAfterSeconds: number;
  /** Milliseconds until the requested cost can succeed (`0` when allowed). */
  retryAfterMs: number;
  /** Standard HTTP rate-limit headers (`X-RateLimit-*`, plus `Retry-After` when blocked). */
  headers: Record<string, string>;
}

export interface RateLimiter {
  /** Attempts to consume `cost` units (default `1`) for `key`. */
  consume(key: string, cost?: number): RateLimitDecision;
  /** Inspects current quota for `key` (for a unit request) without consuming capacity. */
  peek(key: string): RateLimitDecision;
  /** Removes stored state for `key`. Returns `true` if the key existed. */
  reset(key: string): boolean;
  /** Removes all tracked keys. */
  clear(): void;
  /** Evicts expired or already-full key entries and returns the number removed. */
  prune(): number;
  /** Number of currently tracked keys in memory. */
  readonly size: number;
}

export interface SlidingWindowOptions {
  /** Maximum cumulative cost allowed within `windowMs`. */
  limit: number;
  /** Sliding window duration in milliseconds. */
  windowMs: number;
  /** Clock provider returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
  /** Optional cap on tracked keys; expired keys are pruned first, then LRU keys evicted. */
  maxKeys?: number;
}

export interface TokenBucketOptions {
  /** Maximum burst capacity of tokens in the bucket. */
  capacity: number;
  /** Number of tokens added per `refillIntervalMs`. */
  refillTokens: number;
  /** Refill interval in milliseconds (defaults to `1000`). */
  refillIntervalMs?: number;
  /** Clock provider returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
  /** Optional cap on tracked keys; full keys are pruned first, then LRU keys evicted. */
  maxKeys?: number;
}

function assertPositiveFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
}

function assertOptionalMaxKeys(maxKeys: number | undefined): void {
  if (maxKeys !== undefined && (!Number.isInteger(maxKeys) || maxKeys < 1)) {
    throw new RangeError("maxKeys must be a positive integer");
  }
}

function assertValidKey(key: string): void {
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError("Rate limit key must be a non-empty string");
  }
}

function assertValidCost(cost: number, maxLimit: number): void {
  if (!Number.isFinite(cost) || cost <= 0) {
    throw new RangeError("Cost must be a positive finite number");
  }
  if (cost > maxLimit) {
    throw new RangeError("Cost exceeds configured rate limit capacity");
  }
}

/**
 * Formats standard HTTP rate-limit response headers from a `RateLimitDecision`.
 * Includes `Retry-After` (in whole seconds) only when the request is blocked.
 */
export function formatRateLimitHeaders(
  decision: Pick<RateLimitDecision, "allowed" | "limit" | "remaining" | "resetAt" | "retryAfterSeconds">
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(decision.limit),
    "X-RateLimit-Remaining": String(decision.remaining),
    "X-RateLimit-Reset": String(Math.ceil(decision.resetAt / 1000)),
  };

  if (!decision.allowed) {
    headers["Retry-After"] = String(decision.retryAfterSeconds);
  }

  return headers;
}

function buildDecision(
  allowed: boolean,
  limit: number,
  remaining: number,
  resetAt: number,
  retryAfterMs: number
): RateLimitDecision {
  const normalizedRetryMs = allowed ? 0 : Math.max(0, Math.ceil(retryAfterMs - CEIL_EPSILON));
  const retryAfterSeconds = allowed ? 0 : Math.max(1, Math.ceil((normalizedRetryMs - CEIL_EPSILON) / 1000));
  const base = {
    allowed,
    limit,
    remaining,
    resetAt,
    retryAfterSeconds,
    retryAfterMs: normalizedRetryMs,
  };
  return {
    ...base,
    headers: formatRateLimitHeaders(base),
  };
}

interface WindowEntry {
  ts: number;
  cost: number;
}

interface WindowBucket {
  entries: WindowEntry[];
  head: number;
  used: number;
}

/**
 * Creates an exact sliding-window log rate limiter with `Retry-After` and `X-RateLimit-*` headers.
 */
export function createSlidingWindowLimiter(options: SlidingWindowOptions): RateLimiter {
  assertPositiveFinite(options.limit, "limit");
  assertPositiveFinite(options.windowMs, "windowMs");
  assertOptionalMaxKeys(options.maxKeys);

  const limit = options.limit;
  const windowMs = options.windowMs;
  const now = options.now ?? Date.now;
  const maxKeys = options.maxKeys;
  const buckets = new Map<string, WindowBucket>();

  function compactBucket(bucket: WindowBucket, currentNow: number): void {
    const cutoff = currentNow - windowMs;
    while (bucket.head < bucket.entries.length && bucket.entries[bucket.head].ts <= cutoff) {
      bucket.used -= bucket.entries[bucket.head].cost;
      bucket.head += 1;
    }

    if (bucket.head >= bucket.entries.length) {
      bucket.entries.length = 0;
      bucket.head = 0;
      bucket.used = 0;
    } else if (bucket.head > 64 && bucket.head * 2 >= bucket.entries.length) {
      bucket.entries.splice(0, bucket.head);
      bucket.head = 0;
    }
  }

  function pruneAt(currentNow: number): number {
    let removed = 0;
    for (const [key, bucket] of buckets) {
      compactBucket(bucket, currentNow);
      if (bucket.entries.length === 0) {
        buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  function evictIfNeeded(currentNow: number): void {
    if (maxKeys === undefined || buckets.size < maxKeys) return;
    pruneAt(currentNow);
    while (buckets.size >= maxKeys) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  function computeRetryAfterMs(bucket: WindowBucket, cost: number, currentNow: number): number {
    const needed = bucket.used + cost - limit;
    let freed = 0;
    for (let i = bucket.head; i < bucket.entries.length; i++) {
      freed += bucket.entries[i].cost;
      if (freed >= needed - EPSILON) {
        return Math.max(0, bucket.entries[i].ts + windowMs - currentNow);
      }
    }
    return windowMs;
  }

  return {
    consume(key: string, cost = 1): RateLimitDecision {
      assertValidKey(key);
      assertValidCost(cost, limit);
      const currentNow = now();

      let bucket = buckets.get(key);
      if (bucket) {
        compactBucket(bucket, currentNow);
      }

      if (!bucket) {
        evictIfNeeded(currentNow);
        bucket = { entries: [], head: 0, used: 0 };
      }

      if (bucket.used + cost <= limit + EPSILON) {
        const entryTs =
          bucket.entries.length > 0
            ? Math.max(bucket.entries[bucket.entries.length - 1].ts, currentNow)
            : currentNow;
        bucket.entries.push({ ts: entryTs, cost });
        bucket.used += cost;
        // Refresh LRU order on active write
        buckets.delete(key);
        buckets.set(key, bucket);

        const remaining = Math.floor(Math.max(0, limit - bucket.used + EPSILON));
        const resetAt = Math.ceil(entryTs + windowMs - CEIL_EPSILON);
        return buildDecision(true, limit, remaining, resetAt, 0);
      }

      const remaining = Math.floor(Math.max(0, limit - bucket.used + EPSILON));
      const resetAt = Math.ceil(bucket.entries[bucket.entries.length - 1].ts + windowMs - CEIL_EPSILON);
      const retryAfterMs = computeRetryAfterMs(bucket, cost, currentNow);
      return buildDecision(false, limit, remaining, resetAt, retryAfterMs);
    },

    peek(key: string): RateLimitDecision {
      assertValidKey(key);
      const currentNow = now();
      const bucket = buckets.get(key);
      if (!bucket) {
        const remaining = Math.floor(limit);
        return buildDecision(limit >= 1 - EPSILON, limit, remaining, currentNow, 0);
      }

      compactBucket(bucket, currentNow);
      if (bucket.entries.length === 0) {
        buckets.delete(key);
        const remaining = Math.floor(limit);
        return buildDecision(limit >= 1 - EPSILON, limit, remaining, currentNow, 0);
      }

      const remaining = Math.floor(Math.max(0, limit - bucket.used + EPSILON));
      const resetAt = Math.ceil(bucket.entries[bucket.entries.length - 1].ts + windowMs);
      const unitCost = Math.min(1, limit);
      const allowed = bucket.used + unitCost <= limit + EPSILON;
      const retryAfterMs = allowed ? 0 : computeRetryAfterMs(bucket, unitCost, currentNow);
      return buildDecision(allowed, limit, remaining, resetAt, retryAfterMs);
    },

    reset(key: string): boolean {
      assertValidKey(key);
      return buckets.delete(key);
    },

    clear(): void {
      buckets.clear();
    },

    prune(): number {
      return pruneAt(now());
    },

    get size(): number {
      return buckets.size;
    },
  };
}

interface TokenBucketState {
  tokens: number;
  lastRefillAt: number;
}

/**
 * Creates a continuous token-bucket rate limiter supporting burst capacity and steady refill.
 */
export function createTokenBucketLimiter(options: TokenBucketOptions): RateLimiter {
  assertPositiveFinite(options.capacity, "capacity");
  assertPositiveFinite(options.refillTokens, "refillTokens");
  const refillIntervalMs = options.refillIntervalMs ?? 1000;
  assertPositiveFinite(refillIntervalMs, "refillIntervalMs");
  assertOptionalMaxKeys(options.maxKeys);

  const capacity = options.capacity;
  const refillTokens = options.refillTokens;
  const now = options.now ?? Date.now;
  const maxKeys = options.maxKeys;
  const buckets = new Map<string, TokenBucketState>();

  function getAvailable(state: TokenBucketState | undefined, currentNow: number): number {
    if (!state) return capacity;
    const elapsed = Math.max(0, currentNow - state.lastRefillAt);
    const refilled = (elapsed * refillTokens) / refillIntervalMs;
    return Math.min(capacity, state.tokens + refilled);
  }

  function msToFull(tokens: number): number {
    const missing = Math.max(0, capacity - tokens);
    return (missing * refillIntervalMs) / refillTokens;
  }

  function pruneAt(currentNow: number): number {
    let removed = 0;
    for (const [key, state] of buckets) {
      if (getAvailable(state, currentNow) + EPSILON >= capacity) {
        buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  function evictIfNeeded(currentNow: number): void {
    if (maxKeys === undefined || buckets.size < maxKeys) return;
    pruneAt(currentNow);
    while (buckets.size >= maxKeys) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  return {
    consume(key: string, cost = 1): RateLimitDecision {
      assertValidKey(key);
      assertValidCost(cost, capacity);
      const currentNow = now();

      const existing = buckets.get(key);
      const available = getAvailable(existing, currentNow);

      if (available + EPSILON >= cost) {
        if (!existing) {
          evictIfNeeded(currentNow);
        }
        const nextTokens = Math.max(0, available - cost);
        const nextRefillAt = existing ? Math.max(existing.lastRefillAt, currentNow) : currentNow;
        buckets.delete(key);
        buckets.set(key, { tokens: nextTokens, lastRefillAt: nextRefillAt });

        const remaining = Math.floor(Math.max(0, nextTokens + EPSILON));
        const resetAt = Math.ceil(nextRefillAt + msToFull(nextTokens) - CEIL_EPSILON);
        return buildDecision(true, capacity, remaining, resetAt, 0);
      }

      const remaining = Math.floor(Math.max(0, available + EPSILON));
      const deficit = Math.max(0, cost - available);
      const retryAfterMs = (deficit * refillIntervalMs) / refillTokens;
      const anchorNow = existing ? Math.max(existing.lastRefillAt, currentNow) : currentNow;
      const resetAt = Math.ceil(anchorNow + msToFull(available) - CEIL_EPSILON);
      return buildDecision(false, capacity, remaining, resetAt, retryAfterMs);
    },

    peek(key: string): RateLimitDecision {
      assertValidKey(key);
      const currentNow = now();
      const existing = buckets.get(key);
      const available = getAvailable(existing, currentNow);

      if (existing && available + EPSILON >= capacity) {
        buckets.delete(key);
      }

      const unitCost = Math.min(1, capacity);
      const allowed = available + EPSILON >= unitCost;
      const remaining = Math.floor(Math.max(0, available + EPSILON));
      const anchorNow = existing ? Math.max(existing.lastRefillAt, currentNow) : currentNow;
      const resetAt = Math.ceil(anchorNow + msToFull(available) - CEIL_EPSILON);
      const retryAfterMs = allowed
        ? 0
        : (Math.max(0, unitCost - available) * refillIntervalMs) / refillTokens;
      return buildDecision(allowed, capacity, remaining, resetAt, retryAfterMs);
    },

    reset(key: string): boolean {
      assertValidKey(key);
      return buckets.delete(key);
    },

    clear(): void {
      buckets.clear();
    },

    prune(): number {
      return pruneAt(now());
    },

    get size(): number {
      return buckets.size;
    },
  };
}
