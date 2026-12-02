import "server-only";

import type {
  InitiateInput,
  InitiateResult,
  PaymentGateway,
  PaymentMethod,
  PaymentResult,
  ReturnDisplayStatus,
  VerifyResult,
  WebhookResult,
} from "./types";

// The MyFatoorah v3 payment adapter (Kuwait). It creates a hosted invoice (initiate), reads an
// invoice back by id (verify), and authenticates + binds a provider webhook (parseWebhook). It talks
// to MyFatoorah's REST API with plain `fetch` — NO SDK, zero new dependencies — against the base URL
// configured per environment (test apitest.myfatoorah.com / live Kuwait api.myfatoorah.com).
//
// EDGE-SAFE, like sandbox.ts: this module is in the import graph of registry.ts → instrumentation.ts,
// which Next also compiles for the Edge runtime (proxy.ts runs on Edge). So it uses ONLY Web Crypto
// (crypto.subtle), TextEncoder and btoa — never node:crypto, Buffer, or @/server/log (pino). node-only
// APIs would break that Edge bundle; these globals work in both runtimes.
//
// NO LOGGING here (the adapter cannot import the logger): initiate/verify THROW on any transport/HTTP/
// parse/misconfig error so the caller logs via redactError, and parseWebhook returns { ok:false, reason }
// so the route logs the reason. Thrown messages and `raw` carry NO customer PII — only order/invoice ids.
//
// verify() null discipline (see types.ts): it returns null ONLY when the provider POSITIVELY confirms no
// decision yet (an empty invoice, or Status PENDING). Every transport/HTTP/parse/ambiguous error THROWS,
// because the stale-pending reconciler treats null as "safe to cancel" but SKIPS on a throw.
//
// inspectReturnPayment() is the ONE deliberate exception to the throw-on-error rule: it is DISPLAY-ONLY
// (it never touches money/stock/settlement), so it swallows EVERY error → "unknown" and never throws.

const PROVIDER = "myfatoorah";
// The shopper's payable window: the created invoice expires after one hour.
const PAYMENT_EXPIRY_MS = 60 * 60 * 1000;
// The reconcile floor (PaymentGateway.sessionLifetimeMs): a session younger than this may still have a
// shopper on the hosted page, so reconcile must not force-cancel it. It MUST exceed the payable window
// plus a margin — 90 min = the 60 min expiry + 30 min of slack.
const SESSION_LIFETIME_MS = 90 * 60 * 1000;
// Hard per-request ceiling so an unbounded MyFatoorah latency can never hang the settle/checkout path.
const REQUEST_TIMEOUT_MS = 15_000;
// A tighter ceiling for the DISPLAY-ONLY inspectReturnPayment lookup: it runs during the result-page
// render while the shopper waits for their receipt, so a slow provider must fall back fast (to "unknown"
// → "confirming") rather than hang the page. Settlement is unaffected — this never moves money.
const DISPLAY_TIMEOUT_MS = 6_000;

/** Our app's PaymentMethod → MyFatoorah's v3 PaymentMethod enum. */
function mapMethod(method: PaymentMethod): string {
  switch (method) {
    case "knet":
      return "KNET";
    case "applepay":
      return "APPLE_PAY";
    case "card":
      return "CARD";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a property off an unknown value, or undefined when it is not a plain object. */
function prop(value: unknown, key: string): unknown {
  return isObject(value) ? value[key] : undefined;
}

/**
 * Coerces an unknown provider field to `string | undefined`. Numbers (e.g. a numeric InvoiceId) become
 * their string form; null / undefined / objects become undefined. Used for ids that land in
 * payment_attempts columns, so they are always a string or absent, never `null` or a number.
 */
function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

/**
 * Coerces an unknown provider amount to a finite number, or undefined. A finite number passes through;
 * a finite numeric string (e.g. "40.333") is parsed; anything else — a non-finite number, an empty /
 * whitespace-only / non-numeric string, null, objects — is undefined. MyFatoorah has been observed to
 * send monetary fields as either a JSON number or a numeric string, so both must round-trip to fils.
 * (An empty/whitespace string is rejected deliberately: `Number("")` and `Number("  ")` are 0.)
 */
function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** A value for the webhook signed string: null/undefined → "" (per MyFatoorah's signing scheme). */
function signField(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

/**
 * Builds the MyFatoorah webhook signed string in EXACTLY this field order, over the webhook body's
 * `Data` object (`Data.Invoice.*` + singular `Data.Transaction.*`). A null/undefined value is the empty
 * string. Exported so a unit test can lock the exact order independently.
 */
export function buildWebhookSignedString(data: unknown): string {
  const invoice = prop(data, "Invoice");
  const transaction = prop(data, "Transaction");
  return [
    `Invoice.Id=${signField(prop(invoice, "Id"))}`,
    `Invoice.Status=${signField(prop(invoice, "Status"))}`,
    `Transaction.Status=${signField(prop(transaction, "Status"))}`,
    `Transaction.PaymentId=${signField(prop(transaction, "PaymentId"))}`,
    `Invoice.ExternalIdentifier=${signField(prop(invoice, "ExternalIdentifier"))}`,
  ].join(",");
}

/** HMAC-SHA256(secret, message) as Base64, via Web Crypto (Edge-safe). */
async function hmacBase64(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

/** Constant-time compare of two strings (avoids a signature timing oracle). */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type MyFatoorahConfig = {
  /** MyFatoorah API key (server secret). */
  apiKey: string;
  /** API base URL, e.g. https://apitest.myfatoorah.com (test) or https://api.myfatoorah.com (live KW). */
  baseUrl: string;
  /** Webhook signing secret from the portal. parseWebhook fails closed when it is unset (empty). Secret
   * strength is enforced at boot (assertPaymentConfig requires it in production), not here. */
  webhookSecret: string;
};

export type MyFatoorahDeps = {
  /** Defaults to the global fetch; injected in unit tests. */
  fetchImpl?: typeof fetch;
};

/**
 * Builds a MyFatoorah-backed {@link PaymentGateway}. Pure: it trusts the config it is handed (the
 * registry validates + fails loud on a missing apiKey/baseUrl before calling this). `deps` lets unit
 * tests inject fetch.
 */
export function createMyFatoorahGateway(
  config: MyFatoorahConfig,
  deps: MyFatoorahDeps = {},
): PaymentGateway {
  const apiKey = config.apiKey;
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const webhookSecret = config.webhookSecret;
  const fetchImpl = deps.fetchImpl ?? fetch;

  return {
    provider: PROVIDER,
    sessionLifetimeMs: SESSION_LIFETIME_MS,

    async initiate(input: InitiateInput): Promise<InitiateResult> {
      // Bind the order id in THREE places (belt-and-suspenders) — but verify() authoritatively binds on
      // Invoice.ExternalIdentifier, so that is the one that matters.
      const body = {
        PaymentMethod: mapMethod(input.method),
        PaymentExpiry: new Date(Date.now() + PAYMENT_EXPIRY_MS).toISOString(),
        Order: {
          Amount: Number((input.amountFils / 1000).toFixed(3)),
          Currency: "KWD",
          ExternalIdentifier: input.orderId,
        },
        Customer: { Reference: input.orderId },
        MetaData: { UDF1: input.orderId },
        IntegrationUrls: { Redirection: input.returnUrl },
        Language: input.locale.toUpperCase(),
      };

      const res = await fetchImpl(`${baseUrl}/v3/payments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      // Transport reached the server but it rejected the request. Don't read the body (A09: it can echo
      // customer fields) — the status + our own order id are enough.
      if (!res.ok) {
        throw new Error(`MyFatoorah create failed for order ${input.orderId}: HTTP ${res.status}`);
      }

      // A non-JSON 200 throws out of res.json() — which is the correct fail-loud behavior.
      const parsed: unknown = await res.json();
      const isSuccess = prop(parsed, "IsSuccess");
      const data = prop(parsed, "Data");
      const invoiceId = asString(prop(data, "InvoiceId"));
      const paymentUrl = asString(prop(data, "PaymentURL"));
      if (isSuccess !== true || !invoiceId || !paymentUrl) {
        // Message is a provider validation string (e.g. "Amount is required"), not customer PII. Cap it.
        const message = signField(prop(parsed, "Message")).slice(0, 200);
        throw new Error(
          `MyFatoorah create rejected for order ${input.orderId}: IsSuccess=${String(isSuccess)} Message="${message}"`,
        );
      }
      return { redirectUrl: paymentUrl, providerPaymentId: invoiceId };
    },

    async verify(ref: { providerPaymentId: string }): Promise<VerifyResult | null> {
      const invoiceId = ref.providerPaymentId;
      const res = await fetchImpl(`${baseUrl}/v3/invoices/${encodeURIComponent(invoiceId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      // A fetch reject / timeout propagates out of the await above (a throw — correct). An HTTP error is
      // also a throw: never treat it as "no decision", or reconcile would cancel a possibly-paid order.
      if (!res.ok) {
        throw new Error(`MyFatoorah inquiry failed for invoice ${invoiceId}: HTTP ${res.status}`);
      }

      const parsed: unknown = await res.json();
      const isSuccess = prop(parsed, "IsSuccess");

      if (isSuccess === false) {
        const message = asString(prop(parsed, "Message"));
        // An empty invoice (shopper has not paid yet) is the ONLY positive "no decision" → null. Match on
        // a normalized substring so a provider reword / case / whitespace change can't flip a pending
        // invoice into the throw branch (which would make the stale-pending reconciler skip it forever).
        if ((message ?? "").trim().toLowerCase().includes("no invoices match")) return null;
        // Any other failure is ambiguous — throw rather than guess "not paid".
        throw new Error(
          `MyFatoorah inquiry rejected for invoice ${invoiceId}: Message="${signField(message).slice(0, 200)}"`,
        );
      }
      // A non-boolean IsSuccess, a null/array body, or a missing Invoice is malformed — throw, never null.
      if (isSuccess !== true) {
        throw new Error(`MyFatoorah inquiry malformed for invoice ${invoiceId}: IsSuccess=${String(isSuccess)}`);
      }

      const data = prop(parsed, "Data");
      const invoice = prop(data, "Invoice");
      if (!isObject(invoice)) {
        throw new Error(`MyFatoorah inquiry missing Invoice for invoice ${invoiceId}`);
      }
      const status = asString(invoice.Status);
      // raw.orderId MUST be ExternalIdentifier — settle.ts binds on verify.raw.orderId === order.id.
      const orderId = asString(invoice.ExternalIdentifier);
      const amount = prop(data, "Amount");
      const amountValue = prop(amount, "ValueInBaseCurrency");
      // MyFatoorah may send the amount as a number OR a numeric string; asFiniteNumber accepts both.
      const baseCurrency = asString(prop(amount, "BaseCurrency"));

      if (status === "PAID") {
        // A PAID invoice without a finite amount or a currency is malformed — throw rather than record
        // NaN fils or silently assume KWD (settle re-checks amount+currency against the order total).
        const amountNum = asFiniteNumber(amountValue);
        if (amountNum === undefined) {
          throw new Error(`MyFatoorah PAID invoice ${invoiceId} has a non-numeric amount`);
        }
        if (!baseCurrency) {
          throw new Error(`MyFatoorah PAID invoice ${invoiceId} has no BaseCurrency`);
        }
        const transactions = prop(data, "Transactions");
        const txList: unknown[] = Array.isArray(transactions) ? transactions : [];
        // Prefer the SUCCESS transaction; else the first that isn't FAILED/CANCELED, so a PAID invoice
        // still carries the reconciliation ids (TrackId/PaymentId/…) without ever grabbing a failed
        // attempt's ids. A genuinely PAID invoice has a SUCCESS, so the fallback is for edge cases only.
        const txStatus = (t: unknown) => asString(prop(t, "Status"));
        const tx =
          txList.find((t) => txStatus(t) === "SUCCESS") ??
          txList.find((t) => txStatus(t) !== "FAILED" && txStatus(t) !== "CANCELED");
        return {
          providerPaymentId: invoiceId,
          result: "CAPTURED",
          amountFils: Math.round(amountNum * 1000),
          currency: baseCurrency,
          trackId: asString(prop(tx, "TrackId")),
          tranId: asString(prop(tx, "PaymentId")) ?? asString(prop(tx, "Id")),
          ref: asString(prop(tx, "ReferenceId")),
          auth: asString(prop(tx, "AuthorizationId")),
          raw: {
            provider: PROVIDER,
            orderId,
            invoiceId,
            method: asString(prop(tx, "PaymentMethod")),
          },
        };
      }

      if (status === "CANCELED") {
        const amountNum = asFiniteNumber(amountValue);
        return {
          providerPaymentId: invoiceId,
          result: "CANCELED",
          amountFils: amountNum !== undefined ? Math.round(amountNum * 1000) : 0,
          currency: baseCurrency ?? "KWD",
          raw: { provider: PROVIDER, orderId, invoiceId },
        };
      }

      // PENDING is the live retry state (a failed attempt leaves the invoice PENDING) — no decision yet.
      if (status === "PENDING") return null;

      // Any other / unknown status is unexpected — throw, never null.
      throw new Error(`MyFatoorah invoice ${invoiceId} has unexpected status "${signField(status)}"`);
    },

    async parseWebhook(request: Request): Promise<WebhookResult> {
      // Fail CLOSED: an unconfigured (empty) secret can never authenticate a webhook. No length floor —
      // MyFatoorah's real secret length is unverified, and a hard minimum could false-reject every genuine
      // webhook. Secret STRENGTH is enforced at boot (assertPaymentConfig requires it in production).
      if (!webhookSecret) {
        return { ok: false, reason: "webhook secret not configured" };
      }

      const body = await request.text();
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        return { ok: false, reason: "invalid JSON body" };
      }

      // Authenticate FIRST, over the signed string built from the body (odd JSON → all-empty fields,
      // which simply won't match a real signature → "invalid signature", never a TypeError).
      const data = prop(payload, "Data");
      const expected = await hmacBase64(webhookSecret, buildWebhookSignedString(data));
      const provided = request.headers.get("myfatoorah-signature") ?? "";
      if (!timingSafeEqual(provided, expected)) {
        return { ok: false, reason: "invalid signature" };
      }

      const invoice = prop(data, "Invoice");
      const invoiceId = asString(prop(invoice, "Id"));
      const orderId = asString(prop(invoice, "ExternalIdentifier"));
      if (!invoiceId || !orderId) {
        return { ok: false, reason: "missing invoice fields" };
      }

      // parseWebhook AUTHENTICATES + extracts the order binding only. It does NOT call the MyFatoorah
      // API: the route uses only raw.orderId, then settleOrder(orderId) does the authoritative GET-invoice
      // verify. So result/amountFils here are not the money decision.
      const status = asString(prop(invoice, "Status"));
      const result: PaymentResult =
        status === "PAID" ? "CAPTURED" : status === "CANCELED" ? "CANCELED" : "NOT CAPTURED";

      return {
        ok: true,
        verify: {
          providerPaymentId: invoiceId,
          result,
          amountFils: 0,
          currency: "KWD",
          raw: { provider: PROVIDER, orderId, invoiceId },
        },
      };
    },

    async inspectReturnPayment(paymentId: string): Promise<ReturnDisplayStatus> {
      // DISPLAY-ONLY (see types.ts): this reads ONE attempt by the id MyFatoorah appends to the return
      // URL (`?paymentId=`), purely to tell a returning shopper "declined — try again" from "still
      // confirming". It MUST NOT throw and MUST NOT affect settlement, so EVERYTHING is wrapped and any
      // error — transport, HTTP, parse, malformed shape — collapses to "unknown" (keep "confirming").
      try {
        const res = await fetchImpl(`${baseUrl}/v3/payments/${encodeURIComponent(paymentId)}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(DISPLAY_TIMEOUT_MS),
        });
        if (!res.ok) return "unknown";

        const parsed: unknown = await res.json();
        if (prop(parsed, "IsSuccess") !== true) return "unknown";

        const data = prop(parsed, "Data");
        // The single-attempt status may arrive as singular `Data.Transaction` (object) or as the first
        // element of a `Data.Transactions` array — handle both defensively.
        const transaction = prop(data, "Transaction");
        const transactions = prop(data, "Transactions");
        const tx = isObject(transaction)
          ? transaction
          : Array.isArray(transactions)
            ? transactions[0]
            : undefined;
        const txStatus = asString(prop(tx, "Status"));
        const invoiceStatus = asString(prop(prop(data, "Invoice"), "Status"));

        // Precedence matters (paid → declined → pending): a settled attempt must never read as "declined".
        if (invoiceStatus === "PAID" || txStatus === "SUCCESS") return "paid";
        if (txStatus === "FAILED" || txStatus === "CANCELED" || invoiceStatus === "CANCELED") {
          return "declined";
        }
        if (txStatus === "INPROGRESS" || txStatus === "AUTHORIZE") return "pending";
        return "unknown";
      } catch {
        return "unknown";
      }
    },
  };
}
