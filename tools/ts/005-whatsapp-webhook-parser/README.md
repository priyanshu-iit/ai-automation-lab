# 005-whatsapp-webhook-parser

Zero-dependency TypeScript parser and normalizer for Meta WhatsApp Cloud API webhooks (`GET` challenge verification + `POST` inbound messages, delivery statuses, and account errors).

## Features
- **Constant-time challenge verification (`verifyWebhookChallenge`):** Validates `hub.mode=subscribe`, `hub.verify_token`, and `hub.challenge` from `URLSearchParams`, query strings, or plain objects.
- **Typed inbound message normalization (`parseWhatsAppWebhook`):** Extracts contact profiles, reply `context`, Click-to-WhatsApp `referral`, and unified `textBody` across `text`, `image`/`video`/`audio`/`document`/`sticker` captions, `interactive` replies (`button_reply`, `list_reply`, `nfm_reply`), `button`, `location`, `reaction`, `contacts`, `order`, and `system` messages.
- **Status & error tracking:** Normalizes `sent` / `delivered` / `read` / `failed` statuses including `conversation`, `pricing`, and Meta error payloads.

## Usage

```ts
import { verifyWebhookChallenge, parseWhatsAppWebhook } from "./index.ts";

// GET /webhook
const challenge = verifyWebhookChallenge(new URL(req.url).searchParams, process.env.WA_VERIFY_TOKEN!);
if (!challenge.ok) return new Response(challenge.reason, { status: challenge.status });

// POST /webhook (pair with 001-webhook-hmac-verifier for X-Hub-Signature-256)
const { messages, statuses } = parseWhatsAppWebhook(await req.text());
for (const msg of messages) {
  console.log(msg.from, msg.type, msg.textBody);
}
```
