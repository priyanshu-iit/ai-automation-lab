export interface SearchParamsLike {
  get(name: string): string | null;
}

export type ChallengeQueryInput =
  | string
  | SearchParamsLike
  | Record<string, string | string[] | undefined>;

export type ChallengeVerificationResult =
  | { ok: true; challenge: string }
  | { ok: false; status: 400 | 403; reason: string };

export type WhatsAppMessageType =
  | "text"
  | "image"
  | "video"
  | "audio"
  | "document"
  | "sticker"
  | "location"
  | "contacts"
  | "interactive"
  | "button"
  | "reaction"
  | "order"
  | "system"
  | "unsupported"
  | "unknown";

export interface NormalizedWebhookError {
  code?: number;
  title?: string;
  message?: string;
  details?: string;
  href?: string;
}

export interface NormalizedMediaPayload {
  kind: "image" | "video" | "audio" | "document" | "sticker";
  id: string;
  mimeType?: string;
  sha256?: string;
  caption?: string;
  filename?: string;
  voice?: boolean;
  animated?: boolean;
}

export interface NormalizedLocationPayload {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}

export interface NormalizedInteractivePayload {
  kind: "button_reply" | "list_reply" | "nfm_reply" | "unknown";
  id?: string;
  title?: string;
  description?: string;
  responseJson?: unknown;
}

export interface NormalizedButtonPayload {
  payload: string;
  text: string;
}

export interface NormalizedReactionPayload {
  targetMessageId: string;
  emoji?: string;
  removed: boolean;
}

export interface NormalizedContactCard {
  formattedName?: string;
  firstName?: string;
  lastName?: string;
  phones: Array<{
    phone?: string;
    waId?: string;
    type?: string;
  }>;
}

export interface NormalizedOrderPayload {
  catalogId?: string;
  text?: string;
  productItems: Array<{
    productRetailerId?: string;
    quantity?: number;
    itemPrice?: number;
    currency?: string;
  }>;
}

export interface NormalizedSystemPayload {
  body?: string;
  newWaId?: string;
  type?: string;
}

export interface NormalizedMessageContext {
  messageId: string;
  from?: string;
  forwarded?: boolean;
  frequentlyForwarded?: boolean;
}

export interface NormalizedReferral {
  sourceUrl?: string;
  sourceId?: string;
  sourceType?: string;
  headline?: string;
  body?: string;
}

export interface NormalizedInboundMessage {
  kind: "message";
  wabaId: string;
  phoneNumberId: string;
  displayPhoneNumber?: string;
  messageId: string;
  from: string;
  waId?: string;
  contactName?: string;
  timestampMs: number;
  timestampIso: string;
  type: WhatsAppMessageType;
  /** Unified human-readable text/caption/reply title for downstream AI routers. */
  textBody?: string;
  text?: { body: string };
  media?: NormalizedMediaPayload;
  location?: NormalizedLocationPayload;
  interactive?: NormalizedInteractivePayload;
  button?: NormalizedButtonPayload;
  reaction?: NormalizedReactionPayload;
  contacts?: NormalizedContactCard[];
  order?: NormalizedOrderPayload;
  system?: NormalizedSystemPayload;
  context?: NormalizedMessageContext;
  referral?: NormalizedReferral;
  errors: NormalizedWebhookError[];
  raw: Record<string, unknown>;
}

export interface NormalizedMessageStatus {
  kind: "status";
  wabaId: string;
  phoneNumberId: string;
  displayPhoneNumber?: string;
  messageId: string;
  recipientId: string;
  status: string;
  timestampMs: number;
  timestampIso: string;
  conversation?: {
    id?: string;
    originType?: string;
    expirationTimestampMs?: number;
  };
  pricing?: {
    billable?: boolean;
    pricingModel?: string;
    category?: string;
  };
  errors: NormalizedWebhookError[];
  raw: Record<string, unknown>;
}

export interface NormalizedAccountErrorEvent {
  kind: "error";
  wabaId: string;
  phoneNumberId: string;
  displayPhoneNumber?: string;
  error: NormalizedWebhookError;
}

export type NormalizedWhatsAppEvent =
  | NormalizedInboundMessage
  | NormalizedMessageStatus
  | NormalizedAccountErrorEvent;

export interface ParsedWhatsAppWebhook {
  object: string;
  events: NormalizedWhatsAppEvent[];
  messages: NormalizedInboundMessage[];
  statuses: NormalizedMessageStatus[];
  errors: NormalizedWebhookError[];
}

export interface ParseWhatsAppWebhookOptions {
  /** Allow non-`"whatsapp_business_account"` `object` values instead of throwing (default: `false`). */
  allowUnknownObject?: boolean;
}

export class WhatsAppWebhookParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WhatsAppWebhookParseError";
  }
}

function timingSafeEqualString(a: string, b: string): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function parseQueryString(raw: string): Record<string, string> {
  const qIndex = raw.indexOf("?");
  const query = qIndex >= 0 ? raw.slice(qIndex + 1) : raw;
  const out: Record<string, string> = {};
  if (!query) return out;

  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const keyRaw = eq >= 0 ? part.slice(0, eq) : part;
    const valRaw = eq >= 0 ? part.slice(eq + 1) : "";
    const key = decodeURIComponent(keyRaw.replace(/\+/g, " "));
    const val = decodeURIComponent(valRaw.replace(/\+/g, " "));
    if (!(key in out)) {
      out[key] = val;
    }
  }
  return out;
}

function readQueryParam(input: ChallengeQueryInput, key: string): string | undefined {
  if (typeof input === "string") {
    return parseQueryString(input)[key];
  }
  if (typeof (input as SearchParamsLike).get === "function") {
    const val = (input as SearchParamsLike).get(key);
    return val === null ? undefined : val;
  }
  const val = (input as Record<string, string | string[] | undefined>)[key];
  if (Array.isArray(val)) return val[0];
  return val;
}

/**
 * Verifies Meta WhatsApp Cloud API's `GET` webhook subscription challenge handshake.
 */
export function verifyWebhookChallenge(
  query: ChallengeQueryInput,
  expectedVerifyToken: string
): ChallengeVerificationResult {
  if (!expectedVerifyToken) {
    throw new TypeError("expectedVerifyToken must be a non-empty string");
  }

  const mode = readQueryParam(query, "hub.mode");
  const token = readQueryParam(query, "hub.verify_token");
  const challenge = readQueryParam(query, "hub.challenge");

  if (!mode || !token || challenge === undefined) {
    return {
      ok: false,
      status: 400,
      reason: "Missing required hub.mode, hub.verify_token, or hub.challenge parameter",
    };
  }

  if (mode !== "subscribe" || !timingSafeEqualString(token, expectedVerifyToken)) {
    return {
      ok: false,
      status: 403,
      reason: "Invalid webhook verification mode or token",
    };
  }

  return { ok: true, challenge };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function parseTimestamp(raw: unknown): { timestampMs: number; timestampIso: string } {
  const seconds = asNumber(raw);
  if (seconds === undefined || seconds < 0) {
    return { timestampMs: 0, timestampIso: new Date(0).toISOString() };
  }
  const timestampMs = Math.round(seconds * 1000);
  return { timestampMs, timestampIso: new Date(timestampMs).toISOString() };
}

function normalizeErrors(rawErrors: unknown): NormalizedWebhookError[] {
  if (!Array.isArray(rawErrors)) return [];
  const out: NormalizedWebhookError[] = [];
  for (const item of rawErrors) {
    const rec = asRecord(item);
    if (!rec) continue;
    const errorData = asRecord(rec.error_data);
    out.push({
      code: asNumber(rec.code),
      title: asString(rec.title),
      message: asString(rec.message),
      details: asString(errorData?.details) ?? asString(rec.details),
      href: asString(rec.href),
    });
  }
  return out;
}

function parseInteractive(raw: Record<string, unknown> | undefined): NormalizedInteractivePayload | undefined {
  if (!raw) return undefined;
  const typeStr = asString(raw.type);

  if (typeStr === "button_reply") {
    const reply = asRecord(raw.button_reply);
    return {
      kind: "button_reply",
      id: asString(reply?.id),
      title: asString(reply?.title),
    };
  }

  if (typeStr === "list_reply") {
    const reply = asRecord(raw.list_reply);
    return {
      kind: "list_reply",
      id: asString(reply?.id),
      title: asString(reply?.title),
      description: asString(reply?.description),
    };
  }

  if (typeStr === "nfm_reply") {
    const reply = asRecord(raw.nfm_reply);
    const jsonText = asString(reply?.response_json);
    let responseJson: unknown = jsonText;
    if (jsonText !== undefined) {
      try {
        responseJson = JSON.parse(jsonText);
      } catch {
        responseJson = jsonText;
      }
    }
    return {
      kind: "nfm_reply",
      title: asString(reply?.body),
      responseJson,
    };
  }

  return { kind: "unknown" };
}

function parseContacts(raw: unknown): NormalizedContactCard[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cards: NormalizedContactCard[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const nameRec = asRecord(rec.name);
    const phonesRaw = Array.isArray(rec.phones) ? rec.phones : [];
    const phones: NormalizedContactCard["phones"] = [];
    for (const phoneItem of phonesRaw) {
      const pRec = asRecord(phoneItem);
      if (!pRec) continue;
      phones.push({
        phone: asString(pRec.phone),
        waId: asString(pRec.wa_id),
        type: asString(pRec.type),
      });
    }
    cards.push({
      formattedName: asString(nameRec?.formatted_name),
      firstName: asString(nameRec?.first_name),
      lastName: asString(nameRec?.last_name),
      phones,
    });
  }
  return cards;
}

function parseOrder(raw: Record<string, unknown> | undefined): NormalizedOrderPayload | undefined {
  if (!raw) return undefined;
  const itemsRaw = Array.isArray(raw.product_items) ? raw.product_items : [];
  const productItems: NormalizedOrderPayload["productItems"] = [];
  for (const item of itemsRaw) {
    const rec = asRecord(item);
    if (!rec) continue;
    productItems.push({
      productRetailerId: asString(rec.product_retailer_id),
      quantity: asNumber(rec.quantity),
      itemPrice: asNumber(rec.item_price),
      currency: asString(rec.currency),
    });
  }
  return {
    catalogId: asString(raw.catalog_id),
    text: asString(raw.text),
    productItems,
  };
}

const KNOWN_TYPES: ReadonlySet<string> = new Set([
  "text",
  "image",
  "video",
  "audio",
  "document",
  "sticker",
  "location",
  "contacts",
  "interactive",
  "button",
  "reaction",
  "order",
  "system",
  "unsupported",
]);

function normalizeMessage(
  msg: Record<string, unknown>,
  meta: {
    wabaId: string;
    phoneNumberId: string;
    displayPhoneNumber?: string;
    contactByWaId: Map<string, { waId: string; name?: string }>;
  }
): NormalizedInboundMessage | undefined {
  const messageId = asString(msg.id);
  const from = asString(msg.from);
  if (!messageId || !from) return undefined;

  const rawType = asString(msg.type) ?? "unknown";
  const type: WhatsAppMessageType = KNOWN_TYPES.has(rawType)
    ? (rawType as WhatsAppMessageType)
    : "unknown";

  const { timestampMs, timestampIso } = parseTimestamp(msg.timestamp);
  const contact = meta.contactByWaId.get(from);

  const base: NormalizedInboundMessage = {
    kind: "message",
    wabaId: meta.wabaId,
    phoneNumberId: meta.phoneNumberId,
    displayPhoneNumber: meta.displayPhoneNumber,
    messageId,
    from,
    waId: contact?.waId ?? from,
    contactName: contact?.name,
    timestampMs,
    timestampIso,
    type,
    errors: normalizeErrors(msg.errors),
    raw: msg,
  };

  const contextRec = asRecord(msg.context);
  if (contextRec && asString(contextRec.id)) {
    base.context = {
      messageId: asString(contextRec.id)!,
      from: asString(contextRec.from),
      forwarded: asBoolean(contextRec.forwarded),
      frequentlyForwarded: asBoolean(contextRec.frequently_forwarded),
    };
  }

  const referralRec = asRecord(msg.referral);
  if (referralRec) {
    base.referral = {
      sourceUrl: asString(referralRec.source_url),
      sourceId: asString(referralRec.source_id),
      sourceType: asString(referralRec.source_type),
      headline: asString(referralRec.headline),
      body: asString(referralRec.body),
    };
  }

  if (type === "text") {
    const textRec = asRecord(msg.text);
    const body = typeof textRec?.body === "string" ? textRec.body : "";
    base.text = { body };
    base.textBody = body;
  } else if (
    type === "image" ||
    type === "video" ||
    type === "audio" ||
    type === "document" ||
    type === "sticker"
  ) {
    const mediaRec = asRecord(msg[type]);
    if (mediaRec && asString(mediaRec.id)) {
      const caption = asString(mediaRec.caption);
      base.media = {
        kind: type,
        id: asString(mediaRec.id)!,
        mimeType: asString(mediaRec.mime_type),
        sha256: asString(mediaRec.sha256),
        caption,
        filename: asString(mediaRec.filename),
        voice: asBoolean(mediaRec.voice),
        animated: asBoolean(mediaRec.animated),
      };
      if (caption !== undefined) {
        base.textBody = caption;
      }
    }
  } else if (type === "location") {
    const locRec = asRecord(msg.location);
    const latitude = asNumber(locRec?.latitude);
    const longitude = asNumber(locRec?.longitude);
    if (latitude !== undefined && longitude !== undefined) {
      const name = asString(locRec?.name);
      const address = asString(locRec?.address);
      base.location = { latitude, longitude, name, address };
      base.textBody = [name, address].filter(Boolean).join(" — ") || `${latitude},${longitude}`;
    }
  } else if (type === "interactive") {
    const interactive = parseInteractive(asRecord(msg.interactive));
    if (interactive) {
      base.interactive = interactive;
      base.textBody = interactive.title ?? interactive.id;
    }
  } else if (type === "button") {
    const btnRec = asRecord(msg.button);
    const payload = typeof btnRec?.payload === "string" ? btnRec.payload : "";
    const text = typeof btnRec?.text === "string" ? btnRec.text : "";
    base.button = { payload, text };
    base.textBody = text || payload;
  } else if (type === "reaction") {
    const reactRec = asRecord(msg.reaction);
    const targetMessageId = asString(reactRec?.message_id);
    if (targetMessageId) {
      const emoji = asString(reactRec?.emoji);
      base.reaction = {
        targetMessageId,
        emoji,
        removed: emoji === undefined,
      };
      base.textBody = emoji;
    }
  } else if (type === "contacts") {
    base.contacts = parseContacts(msg.contacts);
  } else if (type === "order") {
    base.order = parseOrder(asRecord(msg.order));
    base.textBody = base.order?.text;
  } else if (type === "system") {
    const sysRec = asRecord(msg.system);
    base.system = {
      body: asString(sysRec?.body),
      newWaId: asString(sysRec?.new_wa_id),
      type: asString(sysRec?.type),
    };
    base.textBody = base.system.body;
  }

  return base;
}

function normalizeStatus(
  statusRec: Record<string, unknown>,
  meta: {
    wabaId: string;
    phoneNumberId: string;
    displayPhoneNumber?: string;
  }
): NormalizedMessageStatus | undefined {
  const messageId = asString(statusRec.id);
  const recipientId = asString(statusRec.recipient_id);
  const status = asString(statusRec.status);
  if (!messageId || !recipientId || !status) return undefined;

  const { timestampMs, timestampIso } = parseTimestamp(statusRec.timestamp);
  const convRec = asRecord(statusRec.conversation);
  const originRec = asRecord(convRec?.origin);
  const expSec = asNumber(convRec?.expiration_timestamp);
  const pricingRec = asRecord(statusRec.pricing);

  return {
    kind: "status",
    wabaId: meta.wabaId,
    phoneNumberId: meta.phoneNumberId,
    displayPhoneNumber: meta.displayPhoneNumber,
    messageId,
    recipientId,
    status,
    timestampMs,
    timestampIso,
    conversation: convRec
      ? {
          id: asString(convRec.id),
          originType: asString(originRec?.type),
          expirationTimestampMs: expSec !== undefined ? Math.round(expSec * 1000) : undefined,
        }
      : undefined,
    pricing: pricingRec
      ? {
          billable: asBoolean(pricingRec.billable),
          pricingModel: asString(pricingRec.pricing_model),
          category: asString(pricingRec.category),
        }
      : undefined,
    errors: normalizeErrors(statusRec.errors),
    raw: statusRec,
  };
}

/**
 * Parses and normalizes a Meta WhatsApp Cloud API webhook payload (JSON string or object).
 */
export function parseWhatsAppWebhook(
  payload: string | unknown,
  options: ParseWhatsAppWebhookOptions = {}
): ParsedWhatsAppWebhook {
  let rootUnknown: unknown = payload;
  if (typeof payload === "string") {
    try {
      rootUnknown = JSON.parse(payload);
    } catch (err) {
      throw new WhatsAppWebhookParseError(
        `Invalid WhatsApp webhook JSON: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const root = asRecord(rootUnknown);
  if (!root) {
    throw new WhatsAppWebhookParseError("WhatsApp webhook payload must be a JSON object");
  }

  const objectName = asString(root.object);
  if (!objectName) {
    throw new WhatsAppWebhookParseError("Missing required 'object' field in webhook payload");
  }
  if (!options.allowUnknownObject && objectName !== "whatsapp_business_account") {
    throw new WhatsAppWebhookParseError(
      `Unsupported webhook object '${objectName}' (expected 'whatsapp_business_account')`
    );
  }

  if (!Array.isArray(root.entry)) {
    throw new WhatsAppWebhookParseError("Missing required 'entry' array in webhook payload");
  }

  const events: NormalizedWhatsAppEvent[] = [];
  const messages: NormalizedInboundMessage[] = [];
  const statuses: NormalizedMessageStatus[] = [];
  const errors: NormalizedWebhookError[] = [];

  for (const entryItem of root.entry) {
    const entry = asRecord(entryItem);
    if (!entry) continue;
    const wabaId = asString(entry.id) ?? "";
    const changes = Array.isArray(entry.changes) ? entry.changes : [];

    for (const changeItem of changes) {
      const change = asRecord(changeItem);
      if (!change) continue;
      if (asString(change.field) !== "messages") continue;

      const value = asRecord(change.value);
      if (!value) continue;

      const metadata = asRecord(value.metadata);
      const phoneNumberId = asString(metadata?.phone_number_id) ?? "";
      const displayPhoneNumber = asString(metadata?.display_phone_number);

      const contactByWaId = new Map<string, { waId: string; name?: string }>();
      if (Array.isArray(value.contacts)) {
        for (const cItem of value.contacts) {
          const cRec = asRecord(cItem);
          const waId = asString(cRec?.wa_id);
          if (!waId) continue;
          const profileRec = asRecord(cRec?.profile);
          contactByWaId.set(waId, { waId, name: asString(profileRec?.name) });
        }
      }

      if (Array.isArray(value.messages)) {
        for (const msgItem of value.messages) {
          const msgRec = asRecord(msgItem);
          if (!msgRec) continue;
          const normalized = normalizeMessage(msgRec, {
            wabaId,
            phoneNumberId,
            displayPhoneNumber,
            contactByWaId,
          });
          if (normalized) {
            messages.push(normalized);
            events.push(normalized);
            if (normalized.errors.length > 0) {
              errors.push(...normalized.errors);
            }
          }
        }
      }

      if (Array.isArray(value.statuses)) {
        for (const statusItem of value.statuses) {
          const statusRec = asRecord(statusItem);
          if (!statusRec) continue;
          const normalized = normalizeStatus(statusRec, {
            wabaId,
            phoneNumberId,
            displayPhoneNumber,
          });
          if (normalized) {
            statuses.push(normalized);
            events.push(normalized);
            if (normalized.errors.length > 0) {
              errors.push(...normalized.errors);
            }
          }
        }
      }

      const topErrors = normalizeErrors(value.errors);
      for (const err of topErrors) {
        errors.push(err);
        events.push({
          kind: "error",
          wabaId,
          phoneNumberId,
          displayPhoneNumber,
          error: err,
        });
      }
    }
  }

  return {
    object: objectName,
    events,
    messages,
    statuses,
    errors,
  };
}
