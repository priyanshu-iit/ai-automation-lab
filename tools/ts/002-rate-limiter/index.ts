const EPSILON = 1e-12;
const CEIL_EPSILON = 1e-9;

function allowanceTolerance(scale: number): number {
  return Math.min(EPSILON, scale * 1e-9);
}

function readNow(now: () => number): number {
  const value = now();
  if (!Number.isFinite(value)) {
    throw new RangeError("Clock provider now() must return a finite number");
  }
  return value;
}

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
  /** Inspects current quota for `key` (defaults to unit request, or `min(1, limit)` when `limit < 1`) without consuming capacity. */
  peek(key: string, cost?: number): RateLimitDecision;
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
  const normalizedRetryMs = allowed ? 0 : Math.max(1, Math.ceil(retryAfterMs - CEIL_EPSILON));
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
      let recomputed = 0;
      for (let i = 0; i < bucket.entries.length; i++) {
        recomputed += bucket.entries[i].cost;
      }
      bucket.used = recomputed;
    } else {
      bucket.used = Math.max(0, bucket.used);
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
    const tol = allowanceTolerance(cost);
    let freed = 0;
    for (let i = bucket.head; i < bucket.entries.length; i++) {
      freed += bucket.entries[i].cost;
      if (freed >= needed - tol) {
        return Math.max(0, bucket.entries[i].ts + windowMs - currentNow);
      }
    }
    return windowMs;
  }

  return {
    consume(key: string, cost = 1): RateLimitDecision {
      assertValidKey(key);
      assertValidCost(cost, limit);
      const currentNow = readNow(now);

      let bucket = buckets.get(key);
      if (bucket) {
        compactBucket(bucket, currentNow);
      }

      if (!bucket) {
        evictIfNeeded(currentNow);
        bucket = { entries: [], head: 0, used: 0 };
      }

      if (bucket.used + cost <= limit + allowanceTolerance(cost)) {
        const entryTs =
          bucket.entries.length > 0
            ? Math.max(bucket.entries[bucket.entries.length - 1].ts, currentNow)
            : currentNow;
        bucket.entries.push({ ts: entryTs, cost });
        bucket.used += cost;
        // Refresh LRU order on active write
        buckets.delete(key);
        buckets.set(key, bucket);

        const remaining = Math.floor(Math.max(0, limit - bucket.used + allowanceTolerance(limit)));
        const resetAt = Math.ceil(entryTs + windowMs - CEIL_EPSILON);
        return buildDecision(true, limit, remaining, resetAt, 0);
      }

      const remaining = Math.floor(Math.max(0, limit - bucket.used + allowanceTolerance(limit)));
      const resetAt = Math.ceil(bucket.entries[bucket.entries.length - 1].ts + windowMs - CEIL_EPSILON);
      const retryAfterMs = computeRetryAfterMs(bucket, cost, currentNow);
      return buildDecision(false, limit, remaining, resetAt, retryAfterMs);
    },

    peek(key: string, cost?: number): RateLimitDecision {
      assertValidKey(key);
      if (cost !== undefined) {
        assertValidCost(cost, limit);
      }
      const targetCost = cost ?? Math.min(1, limit);
      const currentNow = readNow(now);
      const bucket = buckets.get(key);
      if (!bucket) {
        const remaining = Math.floor(Math.max(0, limit + allowanceTolerance(limit)));
        return buildDecision(true, limit, remaining, Math.ceil(currentNow - CEIL_EPSILON), 0);
      }

      compactBucket(bucket, currentNow);
      if (bucket.entries.length === 0) {
        buckets.delete(key);
        const remaining = Math.floor(Math.max(0, limit + allowanceTolerance(limit)));
        return buildDecision(true, limit, remaining, Math.ceil(currentNow - CEIL_EPSILON), 0);
      }

      const remaining = Math.floor(Math.max(0, limit - bucket.used + allowanceTolerance(limit)));
      const resetAt = Math.ceil(bucket.entries[bucket.entries.length - 1].ts + windowMs - CEIL_EPSILON);
      const allowed = bucket.used + targetCost <= limit + allowanceTolerance(targetCost);
      const retryAfterMs = allowed ? 0 : computeRetryAfterMs(bucket, targetCost, currentNow);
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
      return pruneAt(readNow(now));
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
    const capTol = allowanceTolerance(capacity);
    for (const [key, state] of buckets) {
      if (getAvailable(state, currentNow) + capTol >= capacity) {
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
      const currentNow = readNow(now);

      const existing = buckets.get(key);
      const available = getAvailable(existing, currentNow);

      if (available + allowanceTolerance(cost) >= cost) {
        if (!existing) {
          evictIfNeeded(currentNow);
        }
        const nextTokens = Math.max(0, available - cost);
        const nextRefillAt = existing ? Math.max(existing.lastRefillAt, currentNow) : currentNow;
        buckets.delete(key);
        buckets.set(key, { tokens: nextTokens, lastRefillAt: nextRefillAt });

        const remaining = Math.floor(Math.max(0, nextTokens + allowanceTolerance(capacity)));
        const resetAt = Math.ceil(nextRefillAt + msToFull(nextTokens) - CEIL_EPSILON);
        return buildDecision(true, capacity, remaining, resetAt, 0);
      }

      const remaining = Math.floor(Math.max(0, available + allowanceTolerance(capacity)));
      const deficit = Math.max(0, cost - available);
      const anchorNow = existing ? Math.max(existing.lastRefillAt, currentNow) : currentNow;
      const retryAfterMs = (anchorNow - currentNow) + (deficit * refillIntervalMs) / refillTokens;
      const resetAt = Math.ceil(anchorNow + msToFull(available) - CEIL_EPSILON);
      return buildDecision(false, capacity, remaining, resetAt, retryAfterMs);
    },

    peek(key: string, cost?: number): RateLimitDecision {
      assertValidKey(key);
      if (cost !== undefined) {
        assertValidCost(cost, capacity);
      }
      const targetCost = cost ?? Math.min(1, capacity);
      const currentNow = readNow(now);
      const existing = buckets.get(key);
      const available = getAvailable(existing, currentNow);

      if (existing && available + allowanceTolerance(capacity) >= capacity) {
        buckets.delete(key);
      }

      const allowed = available + allowanceTolerance(targetCost) >= targetCost;
      const remaining = Math.floor(Math.max(0, available + allowanceTolerance(capacity)));
      const anchorNow = existing ? Math.max(existing.lastRefillAt, currentNow) : currentNow;
      const resetAt = Math.ceil(anchorNow + msToFull(available) - CEIL_EPSILON);
      const retryAfterMs = allowed
        ? 0
        : (anchorNow - currentNow) + (Math.max(0, targetCost - available) * refillIntervalMs) / refillTokens;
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
      return pruneAt(readNow(now));
    },

    get size(): number {
      return buckets.size;
    },
  };
}
