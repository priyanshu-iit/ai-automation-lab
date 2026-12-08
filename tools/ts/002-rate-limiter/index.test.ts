import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createSlidingWindowLimiter,
  createTokenBucketLimiter,
  formatRateLimitHeaders,
} from "./index.ts";

function createFakeClock(initialMs = 1_700_000_000_000) {
  let current = initialMs;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
    set(ms: number) {
      current = ms;
    },
    get current() {
      return current;
    },
  };
}

describe("002-rate-limiter", () => {
  describe("formatRateLimitHeaders", () => {
    it("omits Retry-After when allowed and includes it when blocked", () => {
      const okHeaders = formatRateLimitHeaders({
        allowed: true,
        limit: 10,
        remaining: 9,
        resetAt: 1_700_000_000_250,
        retryAfterSeconds: 0,
      });
      assert.deepEqual(okHeaders, {
        "X-RateLimit-Limit": "10",
        "X-RateLimit-Remaining": "9",
        "X-RateLimit-Reset": "1700000001",
      });
      assert.equal("Retry-After" in okHeaders, false);

      const blockedHeaders = formatRateLimitHeaders({
        allowed: false,
        limit: 10,
        remaining: 0,
        resetAt: 1_700_000_005_000,
        retryAfterSeconds: 5,
      });
      assert.deepEqual(blockedHeaders, {
        "X-RateLimit-Limit": "10",
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": "1700000005",
        "Retry-After": "5",
      });
    });
  });

  describe("createSlidingWindowLimiter", () => {
    it("enforces limits, tracks remaining quota, and sets Retry-After headers", () => {
      const clock = createFakeClock(10_000);
      const limiter = createSlidingWindowLimiter({
        limit: 3,
        windowMs: 1_000,
        now: clock.now,
      });

      const d1 = limiter.consume("ip:1.2.3.4");
      assert.equal(d1.allowed, true);
      assert.equal(d1.remaining, 2);
      assert.equal(d1.retryAfterSeconds, 0);
      assert.equal(d1.retryAfterMs, 0);
      assert.equal(d1.headers["X-RateLimit-Limit"], "3");
      assert.equal(d1.headers["X-RateLimit-Remaining"], "2");
      assert.equal(d1.headers["Retry-After"], undefined);

      clock.advance(200);
      assert.equal(limiter.consume("ip:1.2.3.4").remaining, 1);

      clock.advance(200);
      const d3 = limiter.consume("ip:1.2.3.4");
      assert.equal(d3.allowed, true);
      assert.equal(d3.remaining, 0);
      assert.equal(d3.resetAt, 11_400);

      clock.advance(100); // now = 10_500; oldest entry is at 10_000 -> expires at 11_000
      const blocked = limiter.consume("ip:1.2.3.4");
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.remaining, 0);
      assert.equal(blocked.retryAfterMs, 500);
      assert.equal(blocked.retryAfterSeconds, 1);
      assert.equal(blocked.headers["Retry-After"], "1");
      assert.equal(blocked.headers["X-RateLimit-Remaining"], "0");
    });

    it("prevents fixed-window boundary bursts and expires slots at exact windowMs", () => {
      const clock = createFakeClock(0);
      const limiter = createSlidingWindowLimiter({
        limit: 2,
        windowMs: 1_000,
        now: clock.now,
      });

      clock.set(900);
      assert.equal(limiter.consume("user:1").allowed, true);
      clock.set(950);
      assert.equal(limiter.consume("user:1").allowed, true);

      // Crossing the 1000ms boundary must NOT reset the sliding window
      clock.set(1_050);
      const blocked = limiter.consume("user:1");
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.retryAfterMs, 850); // 900 + 1000 - 1050

      // Just before 1900ms still blocked
      clock.set(1_899);
      assert.equal(limiter.consume("user:1").allowed, false);

      // At exact 1900ms, the 900ms entry expires
      clock.set(1_900);
      const allowed = limiter.consume("user:1");
      assert.equal(allowed.allowed, true);
      assert.equal(allowed.remaining, 0);
    });

    it("supports weighted costs and calculates retryAfterMs across multiple entries", () => {
      const clock = createFakeClock(0);
      const limiter = createSlidingWindowLimiter({
        limit: 5,
        windowMs: 1_000,
        now: clock.now,
      });

      assert.equal(limiter.consume("tenant:a", 2).remaining, 3);
      clock.advance(200); // t=200
      assert.equal(limiter.consume("tenant:a", 2).remaining, 1);

      clock.advance(100); // t=300; used=4, requesting 3 -> needs 2 freed -> t=0 entry (cost 2) expires at t=1000
      const blocked = limiter.consume("tenant:a", 3);
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.retryAfterMs, 700);
      assert.equal(blocked.retryAfterSeconds, 1);

      // Requesting cost=4 needs 3 freed -> must wait for both t=0 (cost 2) and t=200 (cost 2) -> t=1200
      const blockedBig = limiter.consume("tenant:a", 4);
      assert.equal(blockedBig.allowed, false);
      assert.equal(blockedBig.retryAfterMs, 900);
    });

    it("supports peek without mutation, reset, clear, prune, and maxKeys LRU eviction", () => {
      const clock = createFakeClock(0);
      const limiter = createSlidingWindowLimiter({
        limit: 2,
        windowMs: 1_000,
        now: clock.now,
        maxKeys: 2,
      });

      const emptyPeek = limiter.peek("unknown");
      assert.equal(emptyPeek.allowed, true);
      assert.equal(emptyPeek.remaining, 2);
      assert.equal(limiter.size, 0);

      limiter.consume("k1");
      limiter.consume("k2");
      assert.equal(limiter.size, 2);

      // Touch k1 so k2 becomes LRU
      clock.advance(100);
      limiter.consume("k1");

      // Adding k3 must evict k2 (since neither k1 nor k2 is expired yet)
      limiter.consume("k3");
      assert.equal(limiter.size, 2);
      assert.equal(limiter.peek("k2").remaining, 2); // k2 was evicted
      assert.equal(limiter.peek("k1").remaining, 0); // k1 remained

      clock.advance(1_100);
      assert.equal(limiter.prune(), 2);
      assert.equal(limiter.size, 0);

      limiter.consume("k4");
      assert.equal(limiter.reset("k4"), true);
      assert.equal(limiter.reset("k4"), false);
      limiter.consume("k5");
      limiter.clear();
      assert.equal(limiter.size, 0);
    });

    it("prunes expired keys before evicting active keys when maxKeys is reached", () => {
      const clock = createFakeClock(0);
      const limiter = createSlidingWindowLimiter({
        limit: 2,
        windowMs: 1_000,
        now: clock.now,
        maxKeys: 2,
      });

      limiter.consume("expired-key");
      clock.advance(600);
      limiter.consume("active-key");
      clock.advance(500); // now = 1100: expired-key expired, active-key still active

      limiter.consume("new-key");
      assert.equal(limiter.size, 2);
      assert.equal(limiter.peek("active-key").remaining, 1);
      assert.equal(limiter.peek("new-key").remaining, 1);
    });

    it("compacts large expired logs and handles clock skew safely", () => {
      const clock = createFakeClock(1_000);
      const limiter = createSlidingWindowLimiter({
        limit: 200,
        windowMs: 500,
        now: clock.now,
      });

      for (let i = 0; i < 150; i++) {
        assert.equal(limiter.consume("burst").allowed, true);
        clock.advance(1);
      }
      // Advance past window so >64 entries are compacted
      clock.advance(600);
      const after = limiter.consume("burst");
      assert.equal(after.allowed, true);
      assert.equal(after.remaining, 199);

      // Simulate slight clock regression
      clock.advance(-50);
      const skewed = limiter.consume("burst");
      assert.equal(skewed.allowed, true);
      assert.equal(skewed.remaining, 198);
    });

    it("validates options, keys, and costs", () => {
      assert.throws(() => createSlidingWindowLimiter({ limit: 0, windowMs: 1000 }), RangeError);
      assert.throws(() => createSlidingWindowLimiter({ limit: 5, windowMs: -1 }), RangeError);
      assert.throws(() => createSlidingWindowLimiter({ limit: 5, windowMs: 1000, maxKeys: 0 }), RangeError);

      const limiter = createSlidingWindowLimiter({ limit: 3, windowMs: 1000 });
      assert.throws(() => limiter.consume(""), TypeError);
      assert.throws(() => limiter.peek(""), TypeError);
      assert.throws(() => limiter.reset(""), TypeError);
      assert.throws(() => limiter.consume("k", 0), RangeError);
      assert.throws(() => limiter.consume("k", Number.NaN), RangeError);
      assert.throws(() => limiter.consume("k", 4), RangeError);
    });
  });

  describe("createTokenBucketLimiter", () => {
    it("allows burst up to capacity and refills continuously", () => {
      const clock = createFakeClock(0);
      const limiter = createTokenBucketLimiter({
        capacity: 5,
        refillTokens: 2,
        refillIntervalMs: 1_000,
        now: clock.now,
      });

      assert.equal(limiter.consume("api:key1", 3).remaining, 2);
      assert.equal(limiter.consume("api:key1", 2).remaining, 0);

      const blocked = limiter.consume("api:key1", 1);
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.remaining, 0);
      assert.equal(blocked.retryAfterMs, 500); // 1 token at 2/sec = 500ms
      assert.equal(blocked.retryAfterSeconds, 1);
      assert.equal(blocked.headers["Retry-After"], "1");

      clock.advance(500);
      const refilledOne = limiter.consume("api:key1", 1);
      assert.equal(refilledOne.allowed, true);
      assert.equal(refilledOne.remaining, 0);

      // Long idle clamps at capacity
      clock.advance(60_000);
      const full = limiter.peek("api:key1");
      assert.equal(full.allowed, true);
      assert.equal(full.remaining, 5);
      assert.equal(limiter.size, 0); // full bucket pruned by peek
    });

    it("avoids floating-point drift on fractional refills (0.1 + 0.7 + 0.2)", () => {
      const clock = createFakeClock(0);
      const limiter = createTokenBucketLimiter({
        capacity: 2,
        refillTokens: 1,
        refillIntervalMs: 1_000,
        now: clock.now,
      });

      assert.equal(limiter.consume("fp", 2).allowed, true);
      clock.set(1_100); // +1.1 tokens -> consume 1 -> 0.1 remaining
      assert.equal(limiter.consume("fp", 1).allowed, true);

      clock.set(1_800); // 0.1 + 0.7 = 0.7999999999999999 in IEEE 754
      const blocked = limiter.consume("fp", 1);
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.retryAfterMs, 200);

      clock.set(2_000); // 0.1 + 0.9 = 1.0
      const allowed = limiter.consume("fp", 1);
      assert.equal(allowed.allowed, true);
      assert.equal(allowed.remaining, 0);
    });

    it("supports prune, reset, clear, maxKeys eviction, and clock skew", () => {
      const clock = createFakeClock(1_000);
      const limiter = createTokenBucketLimiter({
        capacity: 2,
        refillTokens: 1,
        refillIntervalMs: 1_000,
        now: clock.now,
        maxKeys: 2,
      });

      limiter.consume("a", 1);
      limiter.consume("b", 2);
      assert.equal(limiter.size, 2);

      // Clock goes backwards slightly: must not grant extra tokens
      clock.advance(-200);
      const skew = limiter.consume("a", 1);
      assert.equal(skew.allowed, true);
      assert.equal(skew.remaining, 0);

      // Evicts oldest ("b") when "c" arrives
      limiter.consume("c", 1);
      assert.equal(limiter.size, 2);
      assert.equal(limiter.peek("b").remaining, 2);

      clock.advance(5_000);
      assert.equal(limiter.prune(), 2);
      assert.equal(limiter.size, 0);

      limiter.consume("d", 1);
      assert.equal(limiter.reset("d"), true);
      assert.equal(limiter.reset("d"), false);
      limiter.consume("e", 1);
      limiter.clear();
      assert.equal(limiter.size, 0);
    });

    it("prunes full buckets before evicting depleted ones when maxKeys is reached", () => {
      const clock = createFakeClock(0);
      const limiter = createTokenBucketLimiter({
        capacity: 2,
        refillTokens: 1,
        refillIntervalMs: 1_000,
        now: clock.now,
        maxKeys: 2,
      });

      limiter.consume("recovers", 1); // needs 1000ms to refill
      clock.advance(600);
      limiter.consume("still-depleted", 2); // needs 2000ms to refill
      clock.advance(500); // now = 1100: "recovers" is full again, "still-depleted" has 0.5 tokens

      limiter.consume("fresh", 1);
      assert.equal(limiter.size, 2);
      assert.equal(limiter.peek("still-depleted").remaining, 0);
      assert.equal(limiter.peek("fresh").remaining, 1);
    });

    it("validates options, keys, and costs", () => {
      assert.throws(() => createTokenBucketLimiter({ capacity: 0, refillTokens: 1 }), RangeError);
      assert.throws(() => createTokenBucketLimiter({ capacity: 5, refillTokens: 0 }), RangeError);
      assert.throws(
        () => createTokenBucketLimiter({ capacity: 5, refillTokens: 1, refillIntervalMs: 0 }),
        RangeError
      );
      assert.throws(
        () => createTokenBucketLimiter({ capacity: 5, refillTokens: 1, maxKeys: 1.5 }),
        RangeError
      );

      const limiter = createTokenBucketLimiter({ capacity: 5, refillTokens: 1 });
      assert.throws(() => limiter.consume(""), TypeError);
      assert.throws(() => limiter.consume("k", -1), RangeError);
      assert.throws(() => limiter.consume("k", 6), RangeError);
      assert.throws(() => limiter.peek("k", 0), RangeError);
      assert.throws(() => limiter.peek("k", 6), RangeError);
    });
  });

  describe("edge cases & numerical invariants", () => {
    it("prevents tiny cost (<= 1e-12) bypass when quota is exhausted", () => {
      const clock = createFakeClock(0);
      const sw = createSlidingWindowLimiter({ limit: 1, windowMs: 1_000, now: clock.now });
      assert.equal(sw.consume("k", 1).allowed, true);
      assert.equal(sw.consume("k", 1e-13).allowed, false);

      const tb = createTokenBucketLimiter({
        capacity: 1,
        refillTokens: 1,
        refillIntervalMs: 1_000,
        now: clock.now,
      });
      assert.equal(tb.consume("k", 1).allowed, true);
      for (let i = 0; i < 5; i++) {
        assert.equal(tb.consume("k", 1e-13).allowed, false);
      }
    });

    it("does not wipe small-capacity (< 1e-12) token buckets during peek or prune", () => {
      const clock = createFakeClock(0);
      const tb = createTokenBucketLimiter({
        capacity: 1e-13,
        refillTokens: 1e-13,
        refillIntervalMs: 60_000,
        now: clock.now,
      });

      assert.equal(tb.consume("k", 1e-13).allowed, true);
      assert.equal(tb.size, 1);
      assert.equal(tb.peek("k").allowed, false);
      assert.equal(tb.prune(), 0);
      assert.equal(tb.size, 1);
      assert.equal(tb.consume("k", 1e-13).allowed, false);
    });

    it("handles limit < 1 in peek consistently across fresh, expired, and active buckets", () => {
      const clock = createFakeClock(1_000);
      const sw = createSlidingWindowLimiter({ limit: 0.5, windowMs: 1_000, now: clock.now });

      const fresh = sw.peek("fresh");
      assert.equal(fresh.allowed, true);
      assert.equal(fresh.retryAfterMs, 0);
      assert.equal(fresh.retryAfterSeconds, 0);
      assert.equal(fresh.headers["Retry-After"], undefined);

      assert.equal(sw.consume("used", 0.2).allowed, true);
      assert.equal(sw.peek("used").allowed, false); // default unit cost min(1, 0.5) = 0.5
      assert.equal(sw.peek("used", 0.3).allowed, true);

      clock.advance(1_000);
      const expired = sw.peek("used");
      assert.equal(expired.allowed, true);
      assert.equal(expired.retryAfterMs, 0);
      assert.equal(expired.headers["Retry-After"], undefined);

      const tb = createTokenBucketLimiter({
        capacity: 0.5,
        refillTokens: 0.5,
        refillIntervalMs: 1_000,
        now: clock.now,
      });
      assert.equal(tb.peek("fresh").allowed, true);
      assert.equal(tb.consume("k", 0.3).allowed, true);
      assert.equal(tb.peek("k", 0.2).allowed, true);
      assert.equal(tb.peek("k", 0.3).allowed, false);
    });

    it("keeps peek and consume resetAt consistent on fractional timestamps", () => {
      const clock = createFakeClock(1_000.0000000000002);
      const sw = createSlidingWindowLimiter({ limit: 2, windowMs: 1_000, now: clock.now });
      const c = sw.consume("frac");
      const p = sw.peek("frac");
      assert.equal(p.resetAt, c.resetAt);
    });

    it("never returns retryAfterMs === 0 when blocked and accounts for clock skew in retryAfterMs", () => {
      const clock = createFakeClock(1_000);
      const fastTb = createTokenBucketLimiter({
        capacity: 1,
        refillTokens: 1e12,
        refillIntervalMs: 1,
        now: clock.now,
      });
      assert.equal(fastTb.consume("fast", 1).allowed, true);
      const blockedFast = fastTb.consume("fast", 1);
      assert.equal(blockedFast.allowed, false);
      assert.ok(blockedFast.retryAfterMs >= 1);
      assert.ok(blockedFast.retryAfterSeconds >= 1);

      const skewTb = createTokenBucketLimiter({
        capacity: 2,
        refillTokens: 1,
        refillIntervalMs: 1_000,
        now: clock.now,
      });
      assert.equal(skewTb.consume("skew", 2).allowed, true);
      clock.advance(-200); // now = 800, lastRefillAt = 1000
      const blockedSkew = skewTb.consume("skew", 1);
      assert.equal(blockedSkew.allowed, false);
      assert.equal(blockedSkew.retryAfterMs, 1_200);
      clock.advance(blockedSkew.retryAfterMs); // now = 2000
      assert.equal(skewTb.consume("skew", 1).allowed, true);
    });

    it("computes accurate sliding-window retryAfterMs for small limits and prevents compaction drift", () => {
      const clock = createFakeClock(0);
      const smallSw = createSlidingWindowLimiter({ limit: 1e-13, windowMs: 1_000, now: clock.now });
      assert.equal(smallSw.consume("s", 5e-14).allowed, true);
      clock.advance(500);
      assert.equal(smallSw.consume("s", 5e-14).allowed, true);
      clock.advance(100); // t=600
      const blocked = smallSw.consume("s", 1e-13);
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.retryAfterMs, 900); // must wait until both t=0 and t=500 expire (t=1500)

      // Long-running fractional stream across many log compactions
      let t = 0;
      const driftSw = createSlidingWindowLimiter({ limit: 1, windowMs: 1_000, now: () => t });
      for (let i = 0; i < 10_000; i++) {
        assert.equal(driftSw.consume("stream", 0.1).allowed, true);
        t += 100;
      }
      // Rewind to same timestamp as 10,000th request: 10 active entries of 0.1 = 1.0 used
      t -= 100;
      assert.equal(driftSw.consume("stream", 1e-11).allowed, false);
    });

    it("rejects non-finite clock values", () => {
      const badSw = createSlidingWindowLimiter({ limit: 1, windowMs: 1_000, now: () => Number.NaN });
      assert.throws(() => badSw.consume("k"), RangeError);
      assert.throws(() => badSw.peek("k"), RangeError);
      assert.throws(() => badSw.prune(), RangeError);

      const badTb = createTokenBucketLimiter({
        capacity: 1,
        refillTokens: 1,
        now: () => Number.POSITIVE_INFINITY,
      });
      assert.throws(() => badTb.consume("k"), RangeError);
      assert.throws(() => badTb.peek("k"), RangeError);
      assert.throws(() => badTb.prune(), RangeError);
    });
  });
});
