/**
 * Constant-time hex string comparison to prevent timing side-channel leaks.
 */
function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Signs a raw request payload using Web Crypto HMAC-SHA256 and returns lowercase hex.
 */
export async function signHmacSha256(secret: string, payload: string): Promise<string> {
  if (!secret) throw new Error("Webhook secret must not be empty");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return bytesToHex(new Uint8Array(sigBuffer));
}

/**
 * Verifies a webhook signature (supports optional "sha256=" prefix like GitHub/WhatsApp).
 */
export async function verifyHmacSha256(
  secret: string,
  payload: string,
  providedHeader: string | null | undefined
): Promise<boolean> {
  if (!secret || !providedHeader) return false;
  const normalized = providedHeader.trim().toLowerCase().replace(/^sha256=/, "");
  if (!/^[0-9a-f]{64}$/.test(normalized)) return false;

  const expected = await signHmacSha256(secret, payload);
  return timingSafeEqualHex(normalized, expected);
}
