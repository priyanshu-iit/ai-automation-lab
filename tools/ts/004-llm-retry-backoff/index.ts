export type JitterStrategy = "full" | "equal" | "none";

export interface HeadersLike {
  get(name: string): string | null;
}

export type HeaderSource =
  | HeadersLike
  | Record<string, string | string[] | number | undefined>
  | Iterable<[string, string]>;

export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export interface ResponseLike {
  readonly status: number;
  readonly headers?: HeaderSource;
  readonly body?: { cancel?: () => Promise<void> | void } | null;
}

export interface RetryAttemptContext {
  /** 1-based attempt number (`1` is the initial call). */
  attempt: number;
  /** Configured maximum total attempts. */
  maxAttempts: number;
  /** Abort signal forwarded from options, if any. */
  signal?: AbortSignalLike;
}

export interface RetryDecisionInfo {
  /** 1-based attempt that just failed. */
  attempt: number;
  /** Maximum attempts configured. */
  maxAttempts: number;
  /** Thrown error (if `retryWithBackoff` caught one). */
  error?: unknown;
  /** Returned response (if `retryFetchResponse` received a retryable status). */
  response?: ResponseLike;
  /** Extracted HTTP status code, if present. */
  status?: number;
  /** Extracted `Retry-After` delay in milliseconds, if present. */
  retryAfterMs?: number;
}

export interface RetryEvent extends RetryDecisionInfo {
  /** Computed delay in milliseconds before the next attempt. */
  delayMs: number;
}

export interface RetryBackoffOptions {
  /** Maximum total attempts including the initial call (default: `4`). */
  maxAttempts?: number;
  /** Base delay in milliseconds for attempt 1 -> 2 (default: `500`). */
  baseDelayMs?: number;
  /** Upper bound for exponential backoff in milliseconds (default: `30_000`). */
  maxDelayMs?: number;
  /** Jitter mode applied to exponential backoff (default: `"full"`). */
  jitter?: JitterStrategy;
  /** HTTP status codes treated as retryable (default: `408, 409, 425, 429, 500, 502, 503, 504, 529`). */
  retryableStatuses?: Iterable<number>;
  /** Optional custom predicate overriding default retryability logic. */
  shouldRetry?: (info: RetryDecisionInfo) => boolean;
  /** Optional ceiling for server-requested `Retry-After` delays; if exceeded, stops retrying immediately. */
  maxRetryAfterMs?: number;
  /** Optional abort signal to cancel pending attempts and backoff sleeps. */
  signal?: AbortSignalLike;
  /** Optional hook invoked immediately before sleeping for a retry. */
  onRetry?: (event: RetryEvent) => void | Promise<void>;
  /** Custom sleep implementation (defaults to abort-aware `setTimeout`). */
  sleep?: (ms: number, signal?: AbortSignalLike) => Promise<void>;
  /** Custom PRNG returning `[0, 1)` (defaults to `Math.random`). */
  random?: () => number;
  /** Custom clock returning epoch ms (defaults to `Date.now`). */
  now?: () => number;
}

export const DEFAULT_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([
  408, // Request Timeout
  409, // Conflict / transient lock
  425, // Too Early
  429, // Too Many Requests
  500, // Internal Server Error
  502, // Bad Gateway
  503, // Service Unavailable
  504, // Gateway Timeout
  529, // Overloaded (e.g. Anthropic)
]);

const RETRYABLE_NETWORK_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export class MaxRetryAfterExceededError extends Error {
  readonly retryAfterMs: number;
  readonly maxRetryAfterMs: number;

  constructor(retryAfterMs: number, maxRetryAfterMs: number, cause?: unknown) {
    super(
      `Server Retry-After (${retryAfterMs}ms) exceeds maxRetryAfterMs (${maxRetryAfterMs}ms)`
    );
    this.name = "MaxRetryAfterExceededError";
    this.retryAfterMs = retryAfterMs;
    this.maxRetryAfterMs = maxRetryAfterMs;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

function isHeadersLike(source: HeaderSource): source is HeadersLike {
  return typeof (source as HeadersLike).get === "function";
}

function isIterableEntries(source: HeaderSource): source is Iterable<[string, string]> {
  return typeof (source as Iterable<[string, string]>)[Symbol.iterator] === "function";
}

/**
 * Case-insensitively reads a header value from `Headers`, plain objects, or entry iterables.
 */
export function getHeaderValue(source: HeaderSource | undefined, name: string): string | undefined {
  if (!source) return undefined;
  const target = name.toLowerCase();

  if (isHeadersLike(source)) {
    const val = source.get(name) ?? source.get(target);
    return val === null ? undefined : val;
  }

  if (isIterableEntries(source)) {
    for (const [key, value] of source) {
      if (key.toLowerCase() === target) {
        return value;
      }
    }
    return undefined;
  }

  for (const [key, value] of Object.entries(source)) {
    if (key.toLowerCase() === target && value !== undefined) {
      if (Array.isArray(value)) return value[0];
      return String(value);
    }
  }

  return undefined;
}

/**
 * Parses `retry-after-ms`, `x-retry-after-ms`, or standard HTTP `retry-after` (seconds or HTTP-date).
 * Returns delay in milliseconds (`>= 0`), or `undefined` when absent/invalid.
 */
export function parseRetryAfterMs(
  headers: HeaderSource | undefined,
  nowMs: number = Date.now()
): number | undefined {
  if (!headers) return undefined;

  const msRaw =
    getHeaderValue(headers, "retry-after-ms") ?? getHeaderValue(headers, "x-retry-after-ms");
  if (msRaw !== undefined) {
    const parsedMs = Number(msRaw.trim());
    if (Number.isFinite(parsedMs) && parsedMs >= 0) {
      return Math.ceil(parsedMs);
    }
  }

  const raw = getHeaderValue(headers, "retry-after");
  if (raw === undefined) return undefined;

  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
    return undefined;
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.max(0, Math.ceil(parsedDateMs - nowMs));
  }

  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Extracts an HTTP status code from common SDK/fetch error shapes.
 */
export function extractHttpStatus(error: unknown): number | undefined {
  const obj = asRecord(error);
  if (!obj) return undefined;

  const direct = obj.status ?? obj.statusCode;
  if (typeof direct === "number" && Number.isInteger(direct) && direct >= 100 && direct <= 599) {
    return direct;
  }

  const nested = asRecord(obj.response);
  if (nested) {
    const nestedStatus = nested.status ?? nested.statusCode;
    if (
      typeof nestedStatus === "number" &&
      Number.isInteger(nestedStatus) &&
      nestedStatus >= 100 &&
      nestedStatus <= 599
    ) {
      return nestedStatus;
    }
  }

  return undefined;
}

/**
 * Extracts headers from common SDK/fetch error shapes.
 */
export function extractHeaders(error: unknown): HeaderSource | undefined {
  const obj = asRecord(error);
  if (!obj) return undefined;
  if (obj.headers !== undefined) return obj.headers as HeaderSource;
  const nested = asRecord(obj.response);
  if (nested && nested.headers !== undefined) return nested.headers as HeaderSource;
  return undefined;
}

function extractRetryAfterFromError(error: unknown, nowMs: number): number | undefined {
  const obj = asRecord(error);
  if (obj && typeof obj.retryAfterMs === "number" && Number.isFinite(obj.retryAfterMs) && obj.retryAfterMs >= 0) {
    return Math.ceil(obj.retryAfterMs);
  }
  return parseRetryAfterMs(extractHeaders(error), nowMs);
}

function isAbortError(error: unknown): boolean {
  const obj = asRecord(error);
  return obj?.name === "AbortError";
}

function extractNetworkCode(error: unknown): string | undefined {
  const obj = asRecord(error);
  if (!obj) return undefined;
  if (typeof obj.code === "string") return obj.code;
  const cause = asRecord(obj.cause);
  if (cause && typeof cause.code === "string") return cause.code;
  return undefined;
}

/**
 * Default classifier for whether an error warrants a retry.
 */
export function isRetryableError(
  error: unknown,
  retryableStatuses: ReadonlySet<number> = DEFAULT_RETRYABLE_STATUSES
): boolean {
  if (isAbortError(error)) return false;

  const status = extractHttpStatus(error);
  if (status !== undefined) {
    return retryableStatuses.has(status);
  }

  const code = extractNetworkCode(error);
  if (code && RETRYABLE_NETWORK_CODES.has(code)) {
    return true;
  }

  // `fetch()` throws a TypeError on DNS/connection/network failures across Node & Workers.
  if (error instanceof TypeError) {
    return true;
  }

  const obj = asRecord(error);
  if (obj && typeof obj.message === "string") {
    const msg = obj.message.toLowerCase();
    if (
      msg.includes("rate limit") ||
      msg.includes("overloaded") ||
      msg.includes("temporarily unavailable") ||
      msg.includes("fetch failed") ||
      msg.includes("network error") ||
      msg.includes("socket hang up") ||
      msg.includes("timed out")
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Computes exponential backoff with optional jitter.
 * `retryAttempt` is 0-based (`0` for the sleep after the 1st failed attempt).
 */
export function computeBackoffDelayMs(
  retryAttempt: number,
  options: {
    baseDelayMs: number;
    maxDelayMs: number;
    jitter?: JitterStrategy;
    random?: () => number;
  }
): number {
  if (!Number.isInteger(retryAttempt) || retryAttempt < 0) {
    throw new RangeError("retryAttempt must be a non-negative integer");
  }
  const { baseDelayMs, maxDelayMs, jitter = "full", random = Math.random } = options;

  const exponent = Math.min(retryAttempt, 30);
  const rawCap = baseDelayMs * 2 ** exponent;
  const cap = Number.isFinite(rawCap) ? Math.min(maxDelayMs, rawCap) : maxDelayMs;

  if (jitter === "none") {
    return Math.round(cap);
  }

  const r = Math.min(1, Math.max(0, random()));
  if (jitter === "equal") {
    const half = cap / 2;
    return Math.round(half + r * half);
  }

  return Math.round(r * cap);
}

function createAbortError(signal?: AbortSignalLike): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" ? reason : "Operation aborted");
  err.name = "AbortError";
  return err;
}

export function defaultSleep(ms: number, signal?: AbortSignalLike): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface NormalizedOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitter: JitterStrategy;
  retryableStatuses: ReadonlySet<number>;
  shouldRetry?: (info: RetryDecisionInfo) => boolean;
  maxRetryAfterMs?: number;
  signal?: AbortSignalLike;
  onRetry?: (event: RetryEvent) => void | Promise<void>;
  sleep: (ms: number, signal?: AbortSignalLike) => Promise<void>;
  random: () => number;
  now: () => number;
}

function normalizeOptions(options: RetryBackoffOptions = {}): NormalizedOptions {
  const maxAttempts = options.maxAttempts ?? 4;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  const jitter = options.jitter ?? "full";

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError("maxAttempts must be an integer >= 1");
  }
  if (!Number.isFinite(baseDelayMs) || baseDelayMs <= 0) {
    throw new RangeError("baseDelayMs must be a positive finite number");
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < baseDelayMs) {
    throw new RangeError("maxDelayMs must be a finite number >= baseDelayMs");
  }
  if (jitter !== "full" && jitter !== "equal" && jitter !== "none") {
    throw new RangeError(`Unsupported jitter strategy: ${String(jitter)}`);
  }
  if (
    options.maxRetryAfterMs !== undefined &&
    (!Number.isFinite(options.maxRetryAfterMs) || options.maxRetryAfterMs < 0)
  ) {
    throw new RangeError("maxRetryAfterMs must be a non-negative finite number");
  }

  return {
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    jitter,
    retryableStatuses: options.retryableStatuses
      ? new Set(options.retryableStatuses)
      : DEFAULT_RETRYABLE_STATUSES,
    shouldRetry: options.shouldRetry,
    maxRetryAfterMs: options.maxRetryAfterMs,
    signal: options.signal,
    onRetry: options.onRetry,
    sleep: options.sleep ?? defaultSleep,
    random: options.random ?? Math.random,
    now: options.now ?? Date.now,
  };
}

function computeNextDelay(
  retryIndex: number,
  retryAfterMs: number | undefined,
  cfg: NormalizedOptions
): number {
  const backoff = computeBackoffDelayMs(retryIndex, {
    baseDelayMs: cfg.baseDelayMs,
    maxDelayMs: cfg.maxDelayMs,
    jitter: cfg.jitter,
    random: cfg.random,
  });
  return retryAfterMs !== undefined ? Math.max(backoff, retryAfterMs) : backoff;
}

async function sleepBeforeNextAttempt(
  attempt: number,
  info: RetryDecisionInfo,
  cfg: NormalizedOptions
): Promise<void> {
  const delayMs = computeNextDelay(attempt - 1, info.retryAfterMs, cfg);
  if (cfg.onRetry) {
    await cfg.onRetry({ ...info, delayMs });
  }
  await cfg.sleep(delayMs, cfg.signal);
}

async function handleAttemptError(
  error: unknown,
  attempt: number,
  cfg: NormalizedOptions
): Promise<void> {
  if (cfg.signal?.aborted) {
    throw createAbortError(cfg.signal);
  }
  if (attempt >= cfg.maxAttempts) {
    throw error;
  }

  const status = extractHttpStatus(error);
  const retryAfterMs = extractRetryAfterFromError(error, cfg.now());
  const info: RetryDecisionInfo = {
    attempt,
    maxAttempts: cfg.maxAttempts,
    error,
    status,
    retryAfterMs,
  };

  const canRetry = cfg.shouldRetry
    ? cfg.shouldRetry(info)
    : isRetryableError(error, cfg.retryableStatuses);

  if (!canRetry) {
    throw error;
  }

  if (
    retryAfterMs !== undefined &&
    cfg.maxRetryAfterMs !== undefined &&
    retryAfterMs > cfg.maxRetryAfterMs
  ) {
    throw new MaxRetryAfterExceededError(retryAfterMs, cfg.maxRetryAfterMs, error);
  }

  await sleepBeforeNextAttempt(attempt, info, cfg);
}

/**
 * Executes `fn` with exponential backoff + jitter on transient `429`/`5xx`/network failures.
 */
export async function retryWithBackoff<T>(
  fn: (context: RetryAttemptContext) => Promise<T>,
  options?: RetryBackoffOptions
): Promise<T> {
  const cfg = normalizeOptions(options);

  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    if (cfg.signal?.aborted) {
      throw createAbortError(cfg.signal);
    }

    try {
      return await fn({
        attempt,
        maxAttempts: cfg.maxAttempts,
        signal: cfg.signal,
      });
    } catch (error) {
      await handleAttemptError(error, attempt, cfg);
    }
  }

  throw new Error("Unreachable retry loop state");
}

async function safeCancelBody(response: ResponseLike): Promise<void> {
  try {
    await response.body?.cancel?.();
  } catch {
    // Ignore body cancellation errors when discarding retryable responses.
  }
}

/**
 * Retries a `fetch`-style operation that returns a `Response`-like object (rather than throwing on 429/5xx).
 * Note: network errors thrown by `fetch` itself are also retried via the same backoff policy.
 */
export async function retryFetchResponse<T extends ResponseLike>(
  fn: (context: RetryAttemptContext) => Promise<T>,
  options?: RetryBackoffOptions
): Promise<T> {
  const cfg = normalizeOptions(options);

  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    if (cfg.signal?.aborted) {
      throw createAbortError(cfg.signal);
    }

    let response: T;
    try {
      response = await fn({
        attempt,
        maxAttempts: cfg.maxAttempts,
        signal: cfg.signal,
      });
    } catch (error) {
      await handleAttemptError(error, attempt, cfg);
      continue;
    }

    const retryAfterMs = parseRetryAfterMs(response.headers, cfg.now());
    const info: RetryDecisionInfo = {
      attempt,
      maxAttempts: cfg.maxAttempts,
      response,
      status: response.status,
      retryAfterMs,
    };

    const shouldRetryStatus = cfg.shouldRetry
      ? cfg.shouldRetry(info)
      : cfg.retryableStatuses.has(response.status);

    if (!shouldRetryStatus || attempt >= cfg.maxAttempts) {
      return response;
    }

    if (
      retryAfterMs !== undefined &&
      cfg.maxRetryAfterMs !== undefined &&
      retryAfterMs > cfg.maxRetryAfterMs
    ) {
      return response;
    }

    await safeCancelBody(response);
    await sleepBeforeNextAttempt(attempt, info, cfg);
  }

  throw new Error("Unreachable retryFetchResponse loop state");
}
