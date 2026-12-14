# 004-llm-retry-backoff

Zero-dependency TypeScript exponential backoff + jitter wrapper for LLM APIs (`429`, `5xx`, `529`, transient network failures) and `fetch()` responses.

## Features
- **Full / Equal / None jitter** (`computeBackoffDelayMs`) capped at `maxDelayMs`.
- **`Retry-After` aware:** Parses `retry-after-ms`, `x-retry-after-ms`, numeric `retry-after` seconds, and HTTP-dates, with optional `maxRetryAfterMs` protection.
- **SDK & `fetch` support:**
  - `retryWithBackoff(fn, options)` for SDK calls (`@google/genai`, `openai`, `@anthropic-ai/sdk`) that throw errors with `.status` / `.response?.status` / `.headers`.
  - `retryFetchResponse(fn, options)` for raw `fetch()` calls returning `Response` objects (automatically cancels discarded retryable response bodies).
- **AbortSignal safe:** Cancels pending sleep timers cleanly without listener leaks.

## Usage

```ts
import { retryWithBackoff, retryFetchResponse } from "./index.ts";

// 1. Wrapping an LLM SDK call
const completion = await retryWithBackoff(
  ({ signal }) => client.responses.create({ model: "gpt-4.1-mini", input: "Hello" }, { signal }),
  {
    maxAttempts: 4,
    baseDelayMs: 500,
    maxDelayMs: 15_000,
    maxRetryAfterMs: 30_000,
    onRetry: ({ attempt, status, delayMs }) => {
      console.warn(`Retry #${attempt} after status=${status} in ${delayMs}ms`);
    },
  }
);

// 2. Wrapping raw fetch()
const res = await retryFetchResponse(
  ({ signal }) => fetch("https://api.example.com/v1/chat", { method: "POST", signal }),
  { maxAttempts: 3, jitter: "full" }
);
```
