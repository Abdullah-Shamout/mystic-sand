import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildWebhookSignedString, createMyFatoorahGateway } from "./myfatoorah";
import { __resetPaymentRegistryForTest, getGateway } from "./registry";
import type { InitiateInput, PaymentMethod, ReturnDisplayStatus } from "./types";

// Unit coverage for the MyFatoorah v3 adapter with a MOCKED fetch (deps.fetchImpl) and real Request /
// Response fixtures — no network. The webhook tests compute the expected Base64 HMAC INDEPENDENTLY (via
// node:crypto) over a signed string the test builds itself, so they lock the exact field order and the
// Base64 encoding rather than trusting the adapter's own helper round-trip.

const CONFIG = {
  apiKey: "SK_TEST_KEY",
  baseUrl: "https://apitest.myfatoorah.com",
  webhookSecret: "test-webhook-secret-of-sufficient-length", // >= 20 chars
};

const INITIATE_INPUT: InitiateInput = {
  orderId: "MS-20042",
  amountFils: 40333,
  currency: "KWD",
  method: "knet",
  locale: "en",
  returnUrl: "https://shop.example.com/en/checkout/return/",
  origin: "https://shop.example.com",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A vi.fn standing in for `fetch`, typed via the generic so `.mock.calls` is a [url, init?] tuple. */
function fetchReturning(...responses: Array<Response | Error>) {
  let i = 0;
  return vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () => {
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    if (next instanceof Error) throw next;
    return next;
  });
}

type FetchMock = ReturnType<typeof fetchReturning>;

function gatewayWith(fetchImpl: FetchMock, config = CONFIG) {
  return createMyFatoorahGateway(config, { fetchImpl: fetchImpl as unknown as typeof fetch });
}

function requestBody(fetchImpl: FetchMock, callIndex = 0): Record<string, unknown> {
  const init = fetchImpl.mock.calls[callIndex][1] as RequestInit;
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

// ── initiate ──────────────────────────────────────────────────────────────────────────────────────

describe("myfatoorah adapter — initiate", () => {
  const CREATE_OK = {
    IsSuccess: true,
    Message: "",
    Data: {
      InvoiceId: "7429034",
      PaymentId: null,
      PaymentURL: "https://apitest.myfatoorah.com/pay/7429034",
      PaymentCompleted: false,
    },
  };

  it("POSTs the correct request body and returns the invoice id as a string", async () => {
    const fetchImpl = fetchReturning(jsonResponse(CREATE_OK));
    const result = await gatewayWith(fetchImpl).initiate(INITIATE_INPUT);

    expect(result).toEqual({
      redirectUrl: "https://apitest.myfatoorah.com/pay/7429034",
      providerPaymentId: "7429034",
    });

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://apitest.myfatoorah.com/v3/payments");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer SK_TEST_KEY",
      "Content-Type": "application/json",
    });

    const body = requestBody(fetchImpl);
    expect(body.PaymentMethod).toBe("KNET");
    expect(body.Order).toEqual({ Amount: 40.333, Currency: "KWD", ExternalIdentifier: "MS-20042" });
    expect(body.Customer).toEqual({ Reference: "MS-20042" });
    expect(body.MetaData).toEqual({ UDF1: "MS-20042" });
    expect(body.IntegrationUrls).toEqual({ Redirection: INITIATE_INPUT.returnUrl });
    expect(body.Language).toBe("EN");

    // PaymentExpiry is a valid, future, round-trippable UTC ISO string.
    const expiry = body.PaymentExpiry as string;
    expect(new Date(expiry).toISOString()).toBe(expiry);
    expect(new Date(expiry).getTime()).toBeGreaterThan(Date.now());
  });

  it.each<[PaymentMethod, string]>([
    ["knet", "KNET"],
    ["applepay", "APPLE_PAY"],
    ["card", "CARD"],
  ])("maps method %s → %s", async (method, expected) => {
    const fetchImpl = fetchReturning(jsonResponse(CREATE_OK));
    await gatewayWith(fetchImpl).initiate({ ...INITIATE_INPUT, method });
    expect(requestBody(fetchImpl).PaymentMethod).toBe(expected);
  });

  it("sends Language=AR for the Arabic locale", async () => {
    const fetchImpl = fetchReturning(jsonResponse(CREATE_OK));
    await gatewayWith(fetchImpl).initiate({ ...INITIATE_INPUT, locale: "ar" });
    expect(requestBody(fetchImpl).Language).toBe("AR");
  });

  it("formats Amount as fils/1000 to 3 decimals", async () => {
    const fetchImpl = fetchReturning(jsonResponse(CREATE_OK));
    await gatewayWith(fetchImpl).initiate({ ...INITIATE_INPUT, amountFils: 2000 });
    expect((requestBody(fetchImpl).Order as Record<string, unknown>).Amount).toBe(2);
  });

  it("coerces a numeric InvoiceId to a string providerPaymentId", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse({ IsSuccess: true, Data: { InvoiceId: 7429034, PaymentURL: "https://x/pay" } }),
    );
    const result = await gatewayWith(fetchImpl).initiate(INITIATE_INPUT);
    expect(result.providerPaymentId).toBe("7429034");
  });

  it("strips a trailing slash from baseUrl", async () => {
    const fetchImpl = fetchReturning(jsonResponse(CREATE_OK));
    await gatewayWith(fetchImpl, { ...CONFIG, baseUrl: "https://apitest.myfatoorah.com/" }).initiate(
      INITIATE_INPUT,
    );
    expect(fetchImpl.mock.calls[0][0]).toBe("https://apitest.myfatoorah.com/v3/payments");
  });

  it("throws on a non-2xx response", async () => {
    const fetchImpl = fetchReturning(jsonResponse({ IsSuccess: false }, 500));
    await expect(gatewayWith(fetchImpl).initiate(INITIATE_INPUT)).rejects.toThrow(/HTTP 500/);
  });

  it("throws when IsSuccess is false", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse({ IsSuccess: false, Message: "Invalid data", Data: null }),
    );
    await expect(gatewayWith(fetchImpl).initiate(INITIATE_INPUT)).rejects.toThrow(/rejected/);
  });

  it("throws when InvoiceId or PaymentURL is missing", async () => {
    const noUrl = fetchReturning(jsonResponse({ IsSuccess: true, Data: { InvoiceId: "7429034" } }));
    await expect(gatewayWith(noUrl).initiate(INITIATE_INPUT)).rejects.toThrow();

    const noId = fetchReturning(jsonResponse({ IsSuccess: true, Data: { PaymentURL: "https://x" } }));
    await expect(gatewayWith(noId).initiate(INITIATE_INPUT)).rejects.toThrow();
  });
});

// ── verify ────────────────────────────────────────────────────────────────────────────────────────

describe("myfatoorah adapter — verify", () => {
  const REF = { providerPaymentId: "7429034" };

  function paidInvoice(overrides: { transaction?: Record<string, unknown>; amount?: unknown } = {}) {
    return {
      IsSuccess: true,
      Data: {
        Invoice: { Id: "7429034", Status: "PAID", ExternalIdentifier: "MS-20042" },
        Transactions: [
          {
            Id: "tx-1",
            Status: "SUCCESS",
            PaymentMethod: "KNET",
            PaymentId: "100200",
            ReferenceId: "ref-1",
            TrackId: "track-1",
            AuthorizationId: "auth-1",
            ...overrides.transaction,
          },
        ],
        Amount: overrides.amount ?? { BaseCurrency: "KWD", ValueInBaseCurrency: 40.333 },
      },
    };
  }

  it("returns null for an empty invoice (No invoices match)", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse({ IsSuccess: false, Message: "No invoices match this InvoiceId", Data: null }),
    );
    expect(await gatewayWith(fetchImpl).verify(REF)).toBeNull();
  });

  it("throws on any other IsSuccess=false message (does not guess)", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse({ IsSuccess: false, Message: "Invalid API key", Data: null }),
    );
    await expect(gatewayWith(fetchImpl).verify(REF)).rejects.toThrow();
  });

  it("throws on a non-2xx response", async () => {
    const fetchImpl = fetchReturning(jsonResponse({}, 404));
    await expect(gatewayWith(fetchImpl).verify(REF)).rejects.toThrow(/HTTP 404/);
  });

  it("maps PAID → CAPTURED, rounding 40.333 KWD to 40333 fils and carrying the tx ids", async () => {
    const fetchImpl = fetchReturning(jsonResponse(paidInvoice()));
    const result = await gatewayWith(fetchImpl).verify(REF);

    expect(result).not.toBeNull();
    expect(result).toMatchObject({
      providerPaymentId: "7429034",
      result: "CAPTURED",
      amountFils: 40333,
      currency: "KWD",
      trackId: "track-1",
      tranId: "100200",
      ref: "ref-1",
      auth: "auth-1",
    });
    // raw.orderId MUST be the invoice ExternalIdentifier (settle.ts binds on it).
    expect(result?.raw).toEqual({
      provider: "myfatoorah",
      orderId: "MS-20042",
      invoiceId: "7429034",
      method: "KNET",
    });

    // The GET hit the invoice endpoint with the Bearer auth.
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://apitest.myfatoorah.com/v3/invoices/7429034");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer SK_TEST_KEY");
  });

  it("falls back to the transaction Id for tranId when PaymentId is absent", async () => {
    const fetchImpl = fetchReturning(jsonResponse(paidInvoice({ transaction: { PaymentId: null } })));
    const result = await gatewayWith(fetchImpl).verify(REF);
    expect(result?.tranId).toBe("tx-1");
  });

  it("throws on a PAID invoice with a non-numeric amount", async () => {
    const fetchImpl = fetchReturning(jsonResponse(paidInvoice({ amount: { BaseCurrency: "KWD" } })));
    await expect(gatewayWith(fetchImpl).verify(REF)).rejects.toThrow(/non-numeric amount/);
  });

  it("maps CANCELED → CANCELED", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse({
        IsSuccess: true,
        Data: {
          Invoice: { Id: "7429034", Status: "CANCELED", ExternalIdentifier: "MS-20042" },
          Transactions: [],
          Amount: { BaseCurrency: "KWD", ValueInBaseCurrency: 40.333 },
        },
      }),
    );
    const result = await gatewayWith(fetchImpl).verify(REF);
    expect(result).toMatchObject({ result: "CANCELED", amountFils: 40333, currency: "KWD" });
    expect(result?.raw).toEqual({ provider: "myfatoorah", orderId: "MS-20042", invoiceId: "7429034" });
  });

  it("maps CANCELED with no amount to 0 fils / KWD", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse({
        IsSuccess: true,
        Data: { Invoice: { Id: "7429034", Status: "CANCELED", ExternalIdentifier: "MS-20042" } },
      }),
    );
    const result = await gatewayWith(fetchImpl).verify(REF);
    expect(result).toMatchObject({ result: "CANCELED", amountFils: 0, currency: "KWD" });
  });

  it("returns null for a PENDING invoice", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse({
        IsSuccess: true,
        Data: { Invoice: { Id: "7429034", Status: "PENDING", ExternalIdentifier: "MS-20042" } },
      }),
    );
    expect(await gatewayWith(fetchImpl).verify(REF)).toBeNull();
  });

  it("throws on an unexpected status", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse({
        IsSuccess: true,
        Data: { Invoice: { Id: "7429034", Status: "REFUNDED", ExternalIdentifier: "MS-20042" } },
      }),
    );
    await expect(gatewayWith(fetchImpl).verify(REF)).rejects.toThrow(/unexpected status/);
  });

  it("throws when IsSuccess=true but Invoice is missing", async () => {
    const fetchImpl = fetchReturning(jsonResponse({ IsSuccess: true, Data: { Transactions: [] } }));
    await expect(gatewayWith(fetchImpl).verify(REF)).rejects.toThrow(/missing Invoice/);
  });

  it("throws when fetch rejects (timeout / network)", async () => {
    const fetchImpl = fetchReturning(
      Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }),
    );
    await expect(gatewayWith(fetchImpl).verify(REF)).rejects.toThrow();
  });
});

// ── inspectReturnPayment (DISPLAY-ONLY) ─────────────────────────────────────────────────────────────

describe("myfatoorah adapter — inspectReturnPayment", () => {
  const PAYMENT_ID = "100200";

  /** Calls inspectReturnPayment, failing loudly (not silently passing) if the adapter omits the method. */
  async function inspect(fetchImpl: FetchMock, paymentId = PAYMENT_ID): Promise<ReturnDisplayStatus> {
    const gateway = gatewayWith(fetchImpl);
    if (!gateway.inspectReturnPayment) throw new Error("inspectReturnPayment is not implemented");
    return gateway.inspectReturnPayment(paymentId);
  }

  /** A 200 get-payment-details body with a singular Data.Transaction + Data.Invoice (overridable). */
  function paymentResponse(
    data: { transaction?: Record<string, unknown>; invoice?: Record<string, unknown> } = {},
  ) {
    return jsonResponse({
      IsSuccess: true,
      Data: {
        Invoice: { Status: "PENDING", ...data.invoice },
        Transaction: { Status: "INPROGRESS", ...data.transaction },
      },
    });
  }

  it("maps a FAILED transaction to declined", async () => {
    expect(await inspect(fetchReturning(paymentResponse({ transaction: { Status: "FAILED" } })))).toBe(
      "declined",
    );
  });

  it("maps a CANCELED transaction to declined", async () => {
    expect(await inspect(fetchReturning(paymentResponse({ transaction: { Status: "CANCELED" } })))).toBe(
      "declined",
    );
  });

  it("maps a CANCELED invoice to declined", async () => {
    // A non-mapped tx status isolates the Invoice.Status=CANCELED rule.
    const r = await inspect(
      fetchReturning(paymentResponse({ invoice: { Status: "CANCELED" }, transaction: { Status: "X" } })),
    );
    expect(r).toBe("declined");
  });

  it("maps a SUCCESS transaction to paid", async () => {
    expect(await inspect(fetchReturning(paymentResponse({ transaction: { Status: "SUCCESS" } })))).toBe(
      "paid",
    );
  });

  it("maps a PAID invoice to paid", async () => {
    expect(await inspect(fetchReturning(paymentResponse({ invoice: { Status: "PAID" } })))).toBe("paid");
  });

  it("prefers paid over declined when a PAID invoice carries a FAILED tx (retry-after-failure)", async () => {
    const r = await inspect(
      fetchReturning(paymentResponse({ invoice: { Status: "PAID" }, transaction: { Status: "FAILED" } })),
    );
    expect(r).toBe("paid");
  });

  it("maps an INPROGRESS transaction to pending", async () => {
    expect(await inspect(fetchReturning(paymentResponse({ transaction: { Status: "INPROGRESS" } })))).toBe(
      "pending",
    );
  });

  it("maps an AUTHORIZE transaction to pending", async () => {
    expect(await inspect(fetchReturning(paymentResponse({ transaction: { Status: "AUTHORIZE" } })))).toBe(
      "pending",
    );
  });

  it("reads a Data.Transactions ARRAY (first element) when there is no singular Transaction", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse({
        IsSuccess: true,
        Data: {
          Invoice: { Status: "PENDING" },
          Transactions: [{ Status: "FAILED" }],
        },
      }),
    );
    expect(await inspect(fetchImpl)).toBe("declined");
  });

  it("GETs /v3/payments/<encoded id> with the Bearer header", async () => {
    const fetchImpl = fetchReturning(paymentResponse({ transaction: { Status: "SUCCESS" } }));
    await inspect(fetchImpl, "pay 1/2");
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://apitest.myfatoorah.com/v3/payments/pay%201%2F2");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer SK_TEST_KEY");
  });

  it("returns unknown (never throws) on a non-2xx response", async () => {
    expect(await inspect(fetchReturning(jsonResponse({}, 500)))).toBe("unknown");
  });

  it("returns unknown when IsSuccess is false", async () => {
    expect(
      await inspect(fetchReturning(jsonResponse({ IsSuccess: false, Message: "Invalid id", Data: null }))),
    ).toBe("unknown");
  });

  it("returns unknown (NOT a throw) when fetch rejects", async () => {
    const fetchImpl = fetchReturning(
      Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }),
    );
    expect(await inspect(fetchImpl)).toBe("unknown");
  });

  it("returns unknown for an unrecognized transaction status", async () => {
    expect(await inspect(fetchReturning(paymentResponse({ transaction: { Status: "WEIRD" } })))).toBe(
      "unknown",
    );
  });
});

// ── parseWebhook ──────────────────────────────────────────────────────────────────────────────────

describe("myfatoorah adapter — parseWebhook", () => {
  /** Compute the Base64 HMAC the way MyFatoorah does, independently of the adapter. */
  function signB64(signedString: string, secret = CONFIG.webhookSecret): string {
    return createHmac("sha256", secret).update(signedString).digest("base64");
  }

  function webhookRequest(body: string, signature: string): Request {
    return new Request("https://shop.example.com/api/payments/myfatoorah/webhook", {
      method: "POST",
      body,
      headers: { "myfatoorah-signature": signature },
    });
  }

  it("accepts a validly signed webhook and extracts the order binding", async () => {
    const payload = {
      Data: {
        Invoice: { Id: "7429034", Status: "PAID", ExternalIdentifier: "MS-20042" },
        Transaction: { Status: "SUCCESS", PaymentId: "100200" },
      },
    };
    const body = JSON.stringify(payload);

    // Build the signed string INDEPENDENTLY (exact literal field order) and assert the adapter agrees.
    const signedString =
      "Invoice.Id=7429034,Invoice.Status=PAID,Transaction.Status=SUCCESS," +
      "Transaction.PaymentId=100200,Invoice.ExternalIdentifier=MS-20042";
    expect(buildWebhookSignedString(payload.Data)).toBe(signedString);

    const result = await gatewayWith(fetchReturning()).parseWebhook(
      webhookRequest(body, signB64(signedString)),
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.verify.providerPaymentId).toBe("7429034");
      expect(result.verify.result).toBe("CAPTURED");
      expect(result.verify.raw?.orderId).toBe("MS-20042");
      expect(result.verify.raw?.invoiceId).toBe("7429034");
    }
  });

  it("rejects a body whose signed field was tampered after signing", async () => {
    // Sign for PAID, then send a body where Invoice.Status (a SIGNED field) is CANCELED.
    const signedForPaid =
      "Invoice.Id=7429034,Invoice.Status=PAID,Transaction.Status=SUCCESS," +
      "Transaction.PaymentId=100200,Invoice.ExternalIdentifier=MS-20042";
    const tamperedBody = JSON.stringify({
      Data: {
        Invoice: { Id: "7429034", Status: "CANCELED", ExternalIdentifier: "MS-20042" },
        Transaction: { Status: "SUCCESS", PaymentId: "100200" },
      },
    });

    const result = await gatewayWith(fetchReturning()).parseWebhook(
      webhookRequest(tamperedBody, signB64(signedForPaid)),
    );
    expect(result).toEqual({ ok: false, reason: "invalid signature" });
  });

  it("fails closed only on an EMPTY secret; a short non-empty secret is accepted (M6)", async () => {
    const body = JSON.stringify({ Data: { Invoice: { Id: "1", ExternalIdentifier: "MS-1" } } });

    // Empty secret → fails closed.
    const unset = await gatewayWith(fetchReturning(), { ...CONFIG, webhookSecret: "" }).parseWebhook(
      webhookRequest(body, "anything"),
    );
    expect(unset).toEqual({ ok: false, reason: "webhook secret not configured" });

    // A short (non-empty) secret is a VALID secret — the `< 20` floor was removed because MyFatoorah's
    // real secret length is unverified and a floor could false-reject genuine webhooks. A body correctly
    // signed with it authenticates.
    const shortSecret = "short";
    const signed = buildWebhookSignedString({ Invoice: { Id: "1", ExternalIdentifier: "MS-1" } });
    const good = await gatewayWith(fetchReturning(), {
      ...CONFIG,
      webhookSecret: shortSecret,
    }).parseWebhook(webhookRequest(body, signB64(signed, shortSecret)));
    expect(good.ok).toBe(true);
  });

  it("reports missing invoice fields for a validly signed body with no ExternalIdentifier", async () => {
    // Sign with the empty ExternalIdentifier slot so the request PASSES authentication and reaches the
    // field-presence check.
    const payload = { Data: { Invoice: { Id: "7429034", Status: "PAID" }, Transaction: {} } };
    const body = JSON.stringify(payload);
    const signedString =
      "Invoice.Id=7429034,Invoice.Status=PAID,Transaction.Status=,Transaction.PaymentId=," +
      "Invoice.ExternalIdentifier=";
    expect(buildWebhookSignedString(payload.Data)).toBe(signedString);

    const result = await gatewayWith(fetchReturning()).parseWebhook(
      webhookRequest(body, signB64(signedString)),
    );
    expect(result).toEqual({ ok: false, reason: "missing invoice fields" });
  });

  it("reports invalid JSON for an unparseable body", async () => {
    const result = await gatewayWith(fetchReturning()).parseWebhook(
      webhookRequest("{not json", "anything"),
    );
    expect(result).toEqual({ ok: false, reason: "invalid JSON body" });
  });

  it("reaches invalid signature (not a TypeError) for valid-but-non-object JSON", async () => {
    for (const body of ["null", '"x"', "[]"]) {
      const result = await gatewayWith(fetchReturning()).parseWebhook(webhookRequest(body, "anything"));
      expect(result).toEqual({ ok: false, reason: "invalid signature" });
    }
  });
});

// ── registry ──────────────────────────────────────────────────────────────────────────────────────

describe("payment registry — myfatoorah", () => {
  const ENV_KEYS = [
    "PAYMENT_PROVIDER",
    "MYFATOORAH_API_KEY",
    "MYFATOORAH_BASE_URL",
    "MYFATOORAH_WEBHOOK_SECRET",
  ] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    __resetPaymentRegistryForTest();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    __resetPaymentRegistryForTest();
  });

  it("resolves the myfatoorah gateway when the env is configured", () => {
    process.env.PAYMENT_PROVIDER = "myfatoorah";
    process.env.MYFATOORAH_API_KEY = "SK_TEST_KEY";
    process.env.MYFATOORAH_BASE_URL = "https://apitest.myfatoorah.com";
    process.env.MYFATOORAH_WEBHOOK_SECRET = ""; // may be empty — parseWebhook fails closed
    expect(getGateway().provider).toBe("myfatoorah");
  });

  it("fails loud when MYFATOORAH_API_KEY is unset", () => {
    process.env.PAYMENT_PROVIDER = "myfatoorah";
    delete process.env.MYFATOORAH_API_KEY;
    process.env.MYFATOORAH_BASE_URL = "https://apitest.myfatoorah.com";
    expect(() => getGateway()).toThrow(/MYFATOORAH_API_KEY/);
  });
});

// ── fix-round coverage (2026-11-29 adversarial review: L8/L9, string amount, 201, non-JSON, msg variants) ──
describe("myfatoorah adapter — fix-round coverage", () => {
  const REF = { providerPaymentId: "7429034" };

  /** A 200 `GET /v3/invoices` success body with an Invoice + optional Transactions/Amount. */
  function invoiceResponse(invoice: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return jsonResponse({ IsSuccess: true, Data: { Invoice: invoice, ...extra } });
  }

  it("initiate succeeds on HTTP 201", async () => {
    const fetchImpl = fetchReturning(
      jsonResponse({ IsSuccess: true, Data: { InvoiceId: "9001", PaymentURL: "https://x/pay" } }, 201),
    );
    const r = await gatewayWith(fetchImpl).initiate(INITIATE_INPUT);
    expect(r.providerPaymentId).toBe("9001");
  });

  it("initiate throws on a 200 with a non-JSON body", async () => {
    const fetchImpl = fetchReturning(new Response("<html>not json</html>", { status: 200 }));
    await expect(gatewayWith(fetchImpl).initiate(INITIATE_INPUT)).rejects.toThrow();
  });

  it("verify PAID picks the SUCCESS tx out of [FAILED, SUCCESS] (retry-after-failure case)", async () => {
    const fetchImpl = fetchReturning(
      invoiceResponse(
        { Id: "7429034", Status: "PAID", ExternalIdentifier: "MS-20042" },
        {
          Transactions: [
            { Id: "t-fail", Status: "FAILED", PaymentId: "p-fail", TrackId: "trk-fail" },
            { Id: "t-ok", Status: "SUCCESS", PaymentId: "p-ok", TrackId: "trk-ok", ReferenceId: "r-ok", AuthorizationId: "a-ok" },
          ],
          Amount: { BaseCurrency: "KWD", ValueInBaseCurrency: 40.333 },
        },
      ),
    );
    const r = await gatewayWith(fetchImpl).verify(REF);
    expect(r).toMatchObject({ result: "CAPTURED", amountFils: 40333, tranId: "p-ok", trackId: "trk-ok", ref: "r-ok", auth: "a-ok" });
  });

  it("verify PAID reads a non-KWD BaseCurrency instead of assuming KWD", async () => {
    const fetchImpl = fetchReturning(
      invoiceResponse(
        { Id: "7429034", Status: "PAID", ExternalIdentifier: "MS-20042" },
        { Transactions: [{ Id: "t", Status: "SUCCESS" }], Amount: { BaseCurrency: "USD", ValueInBaseCurrency: 10 } },
      ),
    );
    const r = await gatewayWith(fetchImpl).verify(REF);
    expect(r?.currency).toBe("USD");
    expect(r?.amountFils).toBe(10000);
  });

  it("verify PAID accepts a STRING amount (asFiniteNumber)", async () => {
    const fetchImpl = fetchReturning(
      invoiceResponse(
        { Id: "7429034", Status: "PAID", ExternalIdentifier: "MS-20042" },
        { Transactions: [{ Id: "t", Status: "SUCCESS" }], Amount: { BaseCurrency: "KWD", ValueInBaseCurrency: "40.333" } },
      ),
    );
    expect((await gatewayWith(fetchImpl).verify(REF))?.amountFils).toBe(40333);
  });

  it("verify throws on a PAID invoice with no BaseCurrency", async () => {
    const fetchImpl = fetchReturning(
      invoiceResponse(
        { Id: "7429034", Status: "PAID", ExternalIdentifier: "MS-20042" },
        { Transactions: [{ Id: "t", Status: "SUCCESS" }], Amount: { ValueInBaseCurrency: 40.333 } },
      ),
    );
    await expect(gatewayWith(fetchImpl).verify(REF)).rejects.toThrow(/BaseCurrency/);
  });

  it("verify PAID with empty Transactions stays CAPTURED (reconciliation ids undefined, no throw)", async () => {
    const fetchImpl = fetchReturning(
      invoiceResponse(
        { Id: "7429034", Status: "PAID", ExternalIdentifier: "MS-20042" },
        { Transactions: [], Amount: { BaseCurrency: "KWD", ValueInBaseCurrency: 40.333 } },
      ),
    );
    const r = await gatewayWith(fetchImpl).verify(REF);
    expect(r).toMatchObject({ result: "CAPTURED", amountFils: 40333 });
    expect(r?.trackId).toBeUndefined();
    expect(r?.tranId).toBeUndefined();
  });

  it.each(["no invoices match this invoiceid", "  No Invoices Match This InvoiceId  ", "No invoices match"])(
    "verify maps empty-invoice message variant %s to null (normalized match)",
    async (message) => {
      const fetchImpl = fetchReturning(jsonResponse({ IsSuccess: false, Message: message, Data: null }));
      expect(await gatewayWith(fetchImpl).verify(REF)).toBeNull();
    },
  );

  it("parseWebhook accepts a mixed-case signature header (case-insensitive)", async () => {
    const payload = {
      Data: {
        Invoice: { Id: "7429034", Status: "PAID", ExternalIdentifier: "MS-20042" },
        Transaction: { Status: "SUCCESS", PaymentId: "100200" },
      },
    };
    const sig = createHmac("sha256", CONFIG.webhookSecret)
      .update(buildWebhookSignedString(payload.Data))
      .digest("base64");
    const request = new Request("https://shop.example.com/api/payments/myfatoorah/webhook", {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "MyFatoorah-Signature": sig },
    });
    expect((await gatewayWith(fetchReturning()).parseWebhook(request)).ok).toBe(true);
  });
});

// ── registry fix-round coverage (M5 https, baseUrl-unset, memoization) ──────────────────────────────
describe("payment registry — myfatoorah fix-round", () => {
  const ENV_KEYS = ["PAYMENT_PROVIDER", "MYFATOORAH_API_KEY", "MYFATOORAH_BASE_URL", "MYFATOORAH_WEBHOOK_SECRET"] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    __resetPaymentRegistryForTest();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __resetPaymentRegistryForTest();
  });

  it("throws when MYFATOORAH_BASE_URL is unset", () => {
    process.env.PAYMENT_PROVIDER = "myfatoorah";
    process.env.MYFATOORAH_API_KEY = "SK_TEST_KEY";
    delete process.env.MYFATOORAH_BASE_URL;
    expect(() => getGateway()).toThrow(/MYFATOORAH_BASE_URL/);
  });

  it("throws on an http:// base URL (would send the Bearer key in cleartext)", () => {
    process.env.PAYMENT_PROVIDER = "myfatoorah";
    process.env.MYFATOORAH_API_KEY = "SK_TEST_KEY";
    process.env.MYFATOORAH_BASE_URL = "http://apitest.myfatoorah.com";
    expect(() => getGateway()).toThrow(/https:\/\//);
  });

  it("memoizes the gateway until reset", () => {
    process.env.PAYMENT_PROVIDER = "myfatoorah";
    process.env.MYFATOORAH_API_KEY = "SK_TEST_KEY";
    process.env.MYFATOORAH_BASE_URL = "https://apitest.myfatoorah.com";
    const a = getGateway();
    expect(getGateway()).toBe(a);
    __resetPaymentRegistryForTest();
    expect(getGateway()).not.toBe(a);
  });
});
