import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  WhatsAppWebhookParseError,
  parseWhatsAppWebhook,
  verifyWebhookChallenge,
} from "./index.ts";

describe("005-whatsapp-webhook-parser", () => {
  describe("verifyWebhookChallenge", () => {
    it("verifies valid subscribe challenge across URLSearchParams, query string, and objects", () => {
      const params = new URLSearchParams({
        "hub.mode": "subscribe",
        "hub.verify_token": "my-secret-token",
        "hub.challenge": "1158201444",
      });
      assert.deepEqual(verifyWebhookChallenge(params, "my-secret-token"), {
        ok: true,
        challenge: "1158201444",
      });

      assert.deepEqual(
        verifyWebhookChallenge(
          "?hub.mode=subscribe&hub.verify_token=my-secret-token&hub.challenge=98765",
          "my-secret-token"
        ),
        { ok: true, challenge: "98765" }
      );

      assert.deepEqual(
        verifyWebhookChallenge(
          {
            "hub.mode": "subscribe",
            "hub.verify_token": "my-secret-token",
            "hub.challenge": "abc",
          },
          "my-secret-token"
        ),
        { ok: true, challenge: "abc" }
      );
    });

    it("rejects missing params (400) and invalid mode/token (403)", () => {
      assert.equal(verifyWebhookChallenge({}, "secret").ok, false);
      const missing = verifyWebhookChallenge({ "hub.mode": "subscribe" }, "secret");
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.status, 400);

      const wrongToken = verifyWebhookChallenge(
        {
          "hub.mode": "subscribe",
          "hub.verify_token": "wrong",
          "hub.challenge": "123",
        },
        "secret"
      );
      assert.equal(wrongToken.ok, false);
      if (!wrongToken.ok) assert.equal(wrongToken.status, 403);

      const wrongMode = verifyWebhookChallenge(
        {
          "hub.mode": "unsubscribe",
          "hub.verify_token": "secret",
          "hub.challenge": "123",
        },
        "secret"
      );
      assert.equal(wrongMode.ok, false);
      if (!wrongMode.ok) assert.equal(wrongMode.status, 403);

      assert.throws(() => verifyWebhookChallenge({}, ""), TypeError);
    });
  });

  describe("parseWhatsAppWebhook", () => {
    it("normalizes text message with contact metadata, reply context, and referral", () => {
      const payload = JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba_123",
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: {
                    display_phone_number: "15551234567",
                    phone_number_id: "pn_999",
                  },
                  contacts: [{ wa_id: "919876543210", profile: { name: "Priyanshu" } }],
                  messages: [
                    {
                      from: "919876543210",
                      id: "wamid.text1",
                      timestamp: "1734249600",
                      type: "text",
                      text: { body: "Hi, pricing please?" },
                      context: {
                        id: "wamid.prev0",
                        from: "15551234567",
                        forwarded: true,
                      },
                      referral: {
                        source_url: "https://fb.me/ad1",
                        source_id: "ad_42",
                        source_type: "ad",
                        headline: "Automate Leads",
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });

      const parsed = parseWhatsAppWebhook(payload);
      assert.equal(parsed.messages.length, 1);
      assert.equal(parsed.statuses.length, 0);

      const msg = parsed.messages[0];
      assert.equal(msg.wabaId, "waba_123");
      assert.equal(msg.phoneNumberId, "pn_999");
      assert.equal(msg.contactName, "Priyanshu");
      assert.equal(msg.type, "text");
      assert.equal(msg.textBody, "Hi, pricing please?");
      assert.equal(msg.timestampMs, 1734249600 * 1000);
      assert.equal(msg.context?.messageId, "wamid.prev0");
      assert.equal(msg.context?.forwarded, true);
      assert.equal(msg.referral?.sourceId, "ad_42");
    });

    it("normalizes media, interactive, button, location, reaction, contacts, order, and unknown types", () => {
      const parsed = parseWhatsAppWebhook({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba_1",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "pn_1" },
                  messages: [
                    {
                      id: "m_img",
                      from: "15550001",
                      timestamp: "1734249601",
                      type: "image",
                      image: { id: "media_1", mime_type: "image/jpeg", caption: "Receipt" },
                    },
                    {
                      id: "m_aud",
                      from: "15550001",
                      timestamp: "1734249602",
                      type: "audio",
                      audio: { id: "media_2", mime_type: "audio/ogg", voice: true },
                    },
                    {
                      id: "m_btn_reply",
                      from: "15550001",
                      timestamp: "1734249603",
                      type: "interactive",
                      interactive: {
                        type: "button_reply",
                        button_reply: { id: "confirm_yes", title: "Confirm Booking" },
                      },
                    },
                    {
                      id: "m_list_reply",
                      from: "15550001",
                      timestamp: "1734249604",
                      type: "interactive",
                      interactive: {
                        type: "list_reply",
                        list_reply: { id: "plan_pro", title: "Pro Plan", description: "$49/mo" },
                      },
                    },
                    {
                      id: "m_flow",
                      from: "15550001",
                      timestamp: "1734249605",
                      type: "interactive",
                      interactive: {
                        type: "nfm_reply",
                        nfm_reply: { body: "Submitted", response_json: '{"slot":"10:00"}' },
                      },
                    },
                    {
                      id: "m_loc",
                      from: "15550001",
                      timestamp: "1734249606",
                      type: "location",
                      location: { latitude: 25.5357, longitude: 84.8512, name: "IIT Patna" },
                    },
                    {
                      id: "m_react",
                      from: "15550001",
                      timestamp: "1734249607",
                      type: "reaction",
                      reaction: { message_id: "m_prev" },
                    },
                    {
                      id: "m_order",
                      from: "15550001",
                      timestamp: "1734249608",
                      type: "order",
                      order: {
                        catalog_id: "cat_1",
                        text: "Rush order",
                        product_items: [
                          { product_retailer_id: "sku_1", quantity: 2, item_price: 499, currency: "INR" },
                        ],
                      },
                    },
                    {
                      id: "m_future",
                      from: "15550001",
                      timestamp: "1734249609",
                      type: "brand_new_meta_type",
                    },
                  ],
                },
              },
            ],
          },
        ],
      });

      assert.equal(parsed.messages.length, 9);
      assert.equal(parsed.messages[0].media?.caption, "Receipt");
      assert.equal(parsed.messages[0].textBody, "Receipt");
      assert.equal(parsed.messages[1].media?.voice, true);
      assert.equal(parsed.messages[2].interactive?.id, "confirm_yes");
      assert.equal(parsed.messages[2].textBody, "Confirm Booking");
      assert.equal(parsed.messages[3].interactive?.description, "$49/mo");
      assert.deepEqual(parsed.messages[4].interactive?.responseJson, { slot: "10:00" });
      assert.equal(parsed.messages[5].location?.latitude, 25.5357);
      assert.equal(parsed.messages[5].textBody, "IIT Patna");
      assert.equal(parsed.messages[6].reaction?.removed, true);
      assert.equal(parsed.messages[7].order?.productItems[0].quantity, 2);
      assert.equal(parsed.messages[8].type, "unknown");
    });

    it("normalizes button, contacts, and system messages", () => {
      const parsed = parseWhatsAppWebhook({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba_1",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "pn_1" },
                  messages: [
                    {
                      id: "m_btn",
                      from: "15550002",
                      timestamp: "1734249610",
                      type: "button",
                      button: { payload: "YES_CALL", text: "Call me back" },
                    },
                    {
                      id: "m_contacts",
                      from: "15550002",
                      timestamp: "1734249611",
                      type: "contacts",
                      contacts: [
                        {
                          name: { formatted_name: "Ada Lovelace", first_name: "Ada" },
                          phones: [{ phone: "+15551112222", wa_id: "15551112222", type: "CELL" }],
                        },
                      ],
                    },
                    {
                      id: "m_sys",
                      from: "15550002",
                      timestamp: "1734249612",
                      type: "system",
                      system: {
                        body: "User changed phone number",
                        new_wa_id: "15559998888",
                        type: "user_changed_number",
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });

      assert.equal(parsed.messages.length, 3);
      assert.deepEqual(parsed.messages[0].button, {
        payload: "YES_CALL",
        text: "Call me back",
      });
      assert.equal(parsed.messages[0].textBody, "Call me back");
      assert.equal(parsed.messages[1].contacts?.[0].formattedName, "Ada Lovelace");
      assert.equal(parsed.messages[1].contacts?.[0].phones[0].waId, "15551112222");
      assert.equal(parsed.messages[2].system?.newWaId, "15559998888");
      assert.equal(parsed.messages[2].textBody, "User changed phone number");
    });

    it("normalizes delivery statuses, failed status errors, and top-level errors", () => {
      const parsed = parseWhatsAppWebhook({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba_1",
            changes: [
              { field: "account_update", value: { event: "VERIFIED_ACCOUNT" } },
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "pn_1", display_phone_number: "15550000" },
                  statuses: [
                    {
                      id: "wamid.out1",
                      recipient_id: "919876543210",
                      status: "failed",
                      timestamp: "1734249700",
                      conversation: {
                        id: "conv_1",
                        origin: { type: "utility" },
                        expiration_timestamp: "1734336100",
                      },
                      pricing: {
                        billable: false,
                        pricing_model: "CBP",
                        category: "utility",
                      },
                      errors: [
                        {
                          code: 131047,
                          title: "Re-engagement message",
                          error_data: { details: "24h window expired" },
                        },
                      ],
                    },
                  ],
                  errors: [{ code: 100, title: "System warning", message: "Check token" }],
                },
              },
            ],
          },
        ],
      });

      assert.equal(parsed.statuses.length, 1);
      assert.equal(parsed.statuses[0].status, "failed");
      assert.equal(parsed.statuses[0].pricing?.billable, false);
      assert.equal(parsed.statuses[0].conversation?.originType, "utility");
      assert.equal(parsed.statuses[0].errors[0].details, "24h window expired");

      assert.equal(parsed.errors.length, 2);
      assert.equal(parsed.events.length, 2);
      assert.equal(parsed.events[1].kind, "error");
    });

    it("rejects malformed payloads unless allowUnknownObject is set", () => {
      assert.throws(() => parseWhatsAppWebhook("{bad json"), WhatsAppWebhookParseError);
      assert.throws(() => parseWhatsAppWebhook([]), WhatsAppWebhookParseError);
      assert.throws(
        () => parseWhatsAppWebhook({ object: "page", entry: [] }),
        WhatsAppWebhookParseError
      );
      assert.throws(
        () => parseWhatsAppWebhook({ object: "whatsapp_business_account" }),
        WhatsAppWebhookParseError
      );

      const custom = parseWhatsAppWebhook(
        { object: "custom_test", entry: [] },
        { allowUnknownObject: true }
      );
      assert.equal(custom.object, "custom_test");
      assert.deepEqual(custom.events, []);
    });
  });
});
