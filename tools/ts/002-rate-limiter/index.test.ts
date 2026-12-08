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
    });
  });
});
