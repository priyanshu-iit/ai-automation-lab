import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { signHmacSha256, verifyHmacSha256 } from "./index.ts";

describe("001-webhook-hmac-verifier", () => {
  const secret = "whsec_test_secret_123";
  const payload = JSON.stringify({ event: "lead.created", email: "founder@example.com" });

  it("verifies valid raw hex and sha256=-prefixed signatures", async () => {
    const hex = await signHmacSha256(secret, payload);
    assert.equal(await verifyHmacSha256(secret, payload, hex), true);
    assert.equal(await verifyHmacSha256(secret, payload, `sha256=${hex}`), true);
    assert.equal(await verifyHmacSha256(secret, payload, `SHA256=${hex.toUpperCase()}`), true);
  });

  it("rejects tampered payloads, wrong secrets, and malformed headers", async () => {
    const hex = await signHmacSha256(secret, payload);
    assert.equal(await verifyHmacSha256(secret, payload + " ", hex), false);
    assert.equal(await verifyHmacSha256("wrong_secret", payload, hex), false);
    assert.equal(await verifyHmacSha256(secret, payload, "sha256=not-hex"), false);
    assert.equal(await verifyHmacSha256(secret, payload, null), false);
  });
});
