import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MaxRetryAfterExceededError,
  computeBackoffDelayMs,
  extractHttpStatus,
  getHeaderValue,
  isRetryableError,
  parseRetryAfterMs,
  retryFetchResponse,
  retryWithBackoff,
} from "./index.ts";

describe("004-llm-retry-backoff", () => {
  describe("parseRetryAfterMs & header helpers", () => {
    it("reads headers case-insensitively across Headers, records, and tuples", () => {
      const h = new Headers({ "Retry-After": "3" });
      assert.equal(getHeaderValue(h, "retry-after"), "3");
      assert.equal(getHeaderValue({ "X-Retry-After-Ms": "250" }, "x-retry-after-ms"), "250");
      assert.equal(getHeaderValue([["Retry-After", "1.5"]], "retry-after"), "1.5");
    });

    it("parses retry-after-ms, integer/decimal seconds, and HTTP-dates", () => {
      assert.equal(parseRetryAfterMs({ "retry-after-ms": "450" }), 450);
      assert.equal(parseRetryAfterMs({ "x-retry-after-ms": "125.2" }), 126);
      assert.equal(parseRetryAfterMs({ "Retry-After": "2" }), 2000);
      assert.equal(parseRetryAfterMs({ "Retry-After": "1.25" }), 1250);

      const nowMs = Date.parse("2026-12-14T10:00:00.000Z");
      assert.equal(
        parseRetryAfterMs({ "Retry-After": "Mon, 14 Dec 2026 10:00:05 GMT" }, nowMs),
        5000
      );
      assert.equal(
        parseRetryAfterMs({ "Retry-After": "Mon, 14 Dec 2026 09:59:50 GMT" }, nowMs),
        0
      );
      assert.equal(parseRetryAfterMs({ "Retry-After": "not-a-date" }, nowMs), undefined);
    });
  });

  describe("computeBackoffDelayMs", () => {
    it("supports none, full, and equal jitter and caps at maxDelayMs", () => {
      assert.equal(
        computeBackoffDelayMs(0, { baseDelayMs: 500, maxDelayMs: 5000, jitter: "none" }),
        500
      );
      assert.equal(
        computeBackoffDelayMs(2, { baseDelayMs: 500, maxDelayMs: 5000, jitter: "none" }),
        2000
      );
      assert.equal(
        computeBackoffDelayMs(10, { baseDelayMs: 500, maxDelayMs: 5000, jitter: "none" }),
        5000
      );
      assert.equal(
        computeBackoffDelayMs(100, { baseDelayMs: 500, maxDelayMs: 5000, jitter: "none" }),
        5000
      );

      assert.equal(
        computeBackoffDelayMs(1, {
          baseDelayMs: 500,
          maxDelayMs: 5000,
          jitter: "full",
          random: () => 0.25,
        }),
        250
      );

      assert.equal(
        computeBackoffDelayMs(1, {
          baseDelayMs: 500,
          maxDelayMs: 5000,
          jitter: "equal",
          random: () => 0.5,
        }),
        750
      );
    });
  });

  describe("error classification", () => {
    it("retries 429, 5xx, 529, and transient network errors while rejecting 4xx client errors", () => {
      assert.equal(isRetryableError({ status: 429 }), true);
      assert.equal(isRetryableError({ statusCode: 503 }), true);
      assert.equal(isRetryableError({ response: { status: 529 } }), true);
      assert.equal(isRetryableError({ code: "ECONNRESET" }), true);
      assert.equal(isRetryableError(new TypeError("fetch failed")), true);

      assert.equal(isRetryableError({ status: 400 }), false);
      assert.equal(isRetryableError({ status: 401 }), false);
      assert.equal(isRetryableError({ status: 404 }), false);
      assert.equal(isRetryableError({ status: 422 }), false);
      assert.equal(extractHttpStatus({ response: { statusCode: 502 } }), 502);
    });
  });

  describe("retryWithBackoff", () => {
    it("succeeds immediately without sleeping when first attempt passes", async () => {
      const sleeps: number[] = [];
      const result = await retryWithBackoff(
        async ({ attempt }) => {
          assert.equal(attempt, 1);
          return "ok";
        },
        { sleep: async (ms) => void sleeps.push(ms) }
      );

      assert.equal(result, "ok");
      assert.deepEqual(sleeps, []);
    });

    it("retries transient 429/503 errors with exponential backoff and invokes onRetry", async () => {
      const sleeps: number[] = [];
      const events: Array<{ attempt: number; delayMs: number; status?: number }> = [];
      let calls = 0;

      const value = await retryWithBackoff(
        async () => {
          calls += 1;
          if (calls === 1) throw Object.assign(new Error("rate limited"), { status: 429 });
          if (calls === 2) throw Object.assign(new Error("upstream down"), { status: 503 });
          return { text: "hello" };
        },
        {
          maxAttempts: 4,
          baseDelayMs: 100,
          maxDelayMs: 1000,
          jitter: "none",
          sleep: async (ms) => void sleeps.push(ms),
          onRetry: (ev) => void events.push({ attempt: ev.attempt, delayMs: ev.delayMs, status: ev.status }),
        }
      );

      assert.deepEqual(value, { text: "hello" });
      assert.equal(calls, 3);
      assert.deepEqual(sleeps, [100, 200]);
      assert.deepEqual(events, [
        { attempt: 1, delayMs: 100, status: 429 },
        { attempt: 2, delayMs: 200, status: 503 },
      ]);
    });

    it("fails fast on non-retryable 400 errors and throws after exhausting maxAttempts", async () => {
      let nonRetryCalls = 0;
      await assert.rejects(
        () =>
          retryWithBackoff(
            async () => {
              nonRetryCalls += 1;
              throw Object.assign(new Error("bad request"), { status: 400 });
            },
            { maxAttempts: 4, sleep: async () => {} }
          ),
        { message: "bad request" }
      );
      assert.equal(nonRetryCalls, 1);

      let exhaustedCalls = 0;
      await assert.rejects(
        () =>
          retryWithBackoff(
            async () => {
              exhaustedCalls += 1;
              throw Object.assign(new Error("still overloaded"), { status: 529 });
            },
            { maxAttempts: 3, sleep: async () => {} }
          ),
        { message: "still overloaded" }
      );
      assert.equal(exhaustedCalls, 3);
    });

    it("honors Retry-After header when larger than backoff and enforces maxRetryAfterMs", async () => {
      const sleeps: number[] = [];
      let calls = 0;

      const res = await retryWithBackoff(
        async () => {
          calls += 1;
          if (calls === 1) {
            throw Object.assign(new Error("429"), {
              status: 429,
              headers: { "Retry-After": "3" },
            });
          }
          return "recovered";
        },
        {
          baseDelayMs: 100,
          maxDelayMs: 1000,
          jitter: "none",
          maxRetryAfterMs: 5000,
          sleep: async (ms) => void sleeps.push(ms),
        }
      );

      assert.equal(res, "recovered");
      assert.deepEqual(sleeps, [3000]);

      await assert.rejects(
        () =>
          retryWithBackoff(
            async () => {
              throw Object.assign(new Error("429"), {
                status: 429,
                headers: { "Retry-After": "120" },
              });
            },
            { maxRetryAfterMs: 5000, sleep: async () => {} }
          ),
        (err) => err instanceof MaxRetryAfterExceededError && err.retryAfterMs === 120_000
      );
    });

    it("aborts cleanly before attempt or mid-sleep when AbortSignal triggers", async () => {
      const preAborted = new AbortController();
      preAborted.abort(new Error("cancelled early"));

      await assert.rejects(
        () =>
          retryWithBackoff(async () => "never", {
            signal: preAborted.signal,
          }),
        { message: "cancelled early" }
      );

      const controller = new AbortController();
      let attempts = 0;
      const promise = retryWithBackoff(
        async () => {
          attempts += 1;
          setTimeout(() => controller.abort(new Error("aborted in sleep")), 15);
          throw Object.assign(new Error("rate limit"), { status: 429 });
        },
        {
          baseDelayMs: 5000,
          maxDelayMs: 5000,
          jitter: "none",
          signal: controller.signal,
        }
      );

      await assert.rejects(() => promise, { message: "aborted in sleep" });
      assert.equal(attempts, 1);
    });

    it("validates configuration bounds", async () => {
      await assert.rejects(
        () => retryWithBackoff(async () => 1, { maxAttempts: 0 }),
        RangeError
      );
      await assert.rejects(
        () => retryWithBackoff(async () => 1, { baseDelayMs: 1000, maxDelayMs: 500 }),
        RangeError
      );
      await assert.rejects(
        () => retryWithBackoff(async () => 1, { maxRetryAfterMs: -1 }),
        RangeError
      );
    });
  });

  describe("retryFetchResponse", () => {
    it("retries 429/503 responses, cancels discarded bodies, and returns recovered 200 response", async () => {
      const sleeps: number[] = [];
      let cancelledCount = 0;
      let calls = 0;

      const response = await retryFetchResponse(
        async () => {
          calls += 1;
          if (calls === 1) {
            return {
              status: 429,
              headers: new Headers({ "Retry-After": "1" }),
              body: {
                cancel: () => {
                  cancelledCount += 1;
                },
              },
            };
          }
          if (calls === 2) {
            return {
              status: 503,
              headers: new Headers(),
              body: {
                cancel: () => {
                  cancelledCount += 1;
                },
              },
            };
          }
          return { status: 200, headers: new Headers(), body: null };
        },
        {
          baseDelayMs: 100,
          maxDelayMs: 1000,
          jitter: "none",
          sleep: async (ms) => void sleeps.push(ms),
        }
      );

      assert.equal(response.status, 200);
      assert.equal(calls, 3);
      assert.equal(cancelledCount, 2);
      assert.deepEqual(sleeps, [1000, 200]);
    });

    it("returns final response without retrying on 400 or when maxRetryAfterMs is exceeded", async () => {
      let calls = 0;
      const clientErr = await retryFetchResponse(
        async () => {
          calls += 1;
          return { status: 400, headers: new Headers() };
        },
        { maxAttempts: 3, sleep: async () => {} }
      );
      assert.equal(clientErr.status, 400);
      assert.equal(calls, 1);

      let cappedCalls = 0;
      const capped = await retryFetchResponse(
        async () => {
          cappedCalls += 1;
          return { status: 429, headers: { "Retry-After": "300" } };
        },
        { maxAttempts: 4, maxRetryAfterMs: 5000, sleep: async () => {} }
      );
      assert.equal(capped.status, 429);
      assert.equal(cappedCalls, 1);
    });
  });
});
