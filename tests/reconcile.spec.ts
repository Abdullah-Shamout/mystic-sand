import crypto from "node:crypto";

import { expect, test, type Browser, type Page } from "@playwright/test";

import {
  backdateOrder,
  beginBlockingOrderLock,
  clearOrders,
  countCapturedAttempts,
  countLockWaiters,
  countSaleMoves,
  insertMismatchAttempt,
  readLatestOrder,
  readOrder,
  readVariantStock,
  resetOrderToPendingUnsettled,
  setVariantStock,
} from "./db";

// Matches SANDBOX_WEBHOOK_SECRET in playwright.config.ts (webServer env).
const WEBHOOK_SECRET = "test-sandbox-webhook-secret";
const signWebhook = (body: string) => crypto.createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");

/**
 * Records the CAPTURED outcome on a live sandbox session WITHOUT settling the order: a plain no-JS form
 * POST whose `decide` action returns a 303 we never follow (maxRedirects:0), so no /checkout/result
 * render settles it. Mirrors stock.spec's approveWithoutReturnVisit, but takes an EXISTING sandbox URL
 * (the order may already be terminal here — we only want the session's outcome set).
 */
async function approveSessionWithoutSettling(sandboxUrl: string, browser: Browser): Promise<void> {
  const noJs = await browser.newContext({ javaScriptEnabled: false, baseURL: "http://localhost:4319" });
  try {
    const p2 = await noJs.newPage();
    let approvePosted = false;
    await p2.route(/\/sandbox\/pay\//, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fetch({ maxRedirects: 0 }); // hits the server: records CAPTURED on the session, returns 303…
      approvePosted = true;
      await route.fulfill({ status: 200, contentType: "text/plain", body: "ok" }); // …but we don't follow it
    });
    await p2.goto(sandboxUrl);
    await p2.getByRole("button", { name: "Approve payment" }).click();
    await expect.poll(() => approvePosted, { timeout: 10_000 }).toBe(true);
  } finally {
    await noJs.close();
  }
}

// Stale-pending reconcile (src/server/orders/reconcile.ts + /api/orders/reconcile/). The route is
// secret-gated; playwright.config sets RECONCILE_SECRET on the webServer. Desktop only: the whole
// suite shares ONE `next start` process (and its in-memory sandbox sessions), so running these under
// both projects would double up against the same server state.

const RECONCILE_URL = "/api/orders/reconcile/";
const SECRET = "test-reconcile-secret";

async function fillCheckout(page: Page, phone = "99123456") {
  await page.getByLabel("Full name").fill("Reconcile Tester");
  await page.getByLabel("Mobile number").fill(phone);
  await page.getByLabel("Email").fill("reconcile@example.com"); // required at checkout now
  const area = page.getByRole("combobox", { name: "Area" });
  await area.fill("salm");
  await area.press("Enter");
  await page.getByLabel("Block").fill("10");
  await page.getByLabel("Street").fill("Baghdad Street");
  await page.getByLabel("House no.").fill("15");
  await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
}

/** Drive add-to-bag → checkout → the hosted sandbox page, but choose NO outcome. Returns the sandbox
 * `ref` and leaves a fresh PENDING order (with a live provider session) in the DB. */
async function reachSandbox(page: Page, slug: string): Promise<string> {
  await page.goto(`/en/product/${slug}/`);
  await page.getByRole("button", { name: "Add to bag", exact: true }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.goto("/en/checkout/");
  await fillCheckout(page);
  await page.getByTestId("checkout-pay").first().click();
  await page.waitForURL(/\/sandbox\/pay\//, { timeout: 15_000 });
  return new URL(page.url()).searchParams.get("ref")!;
}

async function postReconcile(page: Page, olderThanMinutes: number, secret = SECRET) {
  return page.request.post(RECONCILE_URL, {
    headers: { "x-reconcile-secret": secret },
    data: { olderThanMinutes },
  });
}

test.describe("stale-pending reconcile", () => {
  test.skip(({ isMobile }) => isMobile, "Reconcile specs run on the desktop project (shared server store)");
  // Start each test from an empty orders table so the summary counts reflect only this test's order.
  test.beforeEach(async () => {
    await clearOrders();
  });
  test.afterEach(async () => {
    await clearOrders();
  });

  test("an abandoned pending order (no outcome chosen) is canceled, stock unchanged", async ({ page }) => {
    const before = await readVariantStock("MS-I-50");
    await reachSandbox(page, "i"); // pending order; session has no outcome
    const order = await readLatestOrder();
    expect(order?.status).toBe("pending");
    await backdateOrder(order!.id, 120); // past the 60-min cutoff

    const res = await postReconcile(page, 60);
    expect(res.ok()).toBe(true);
    expect(await res.json()).toEqual({ settled: 0, canceled: 1, skipped: 0 });

    expect((await readOrder(order!.id))?.status).toBe("canceled");
    expect(await readVariantStock("MS-I-50")).toBe(before); // never decremented
  });

  test("a pending order that already has a payment attempt is skipped, never canceled", async ({ page }) => {
    const before = await readVariantStock("MS-I-50");
    await reachSandbox(page, "i");
    const order = await readLatestOrder();
    expect(order?.status).toBe("pending");
    const id = order!.id;
    await insertMismatchAttempt(id); // durable evidence of a (possibly captured) payment
    await backdateOrder(id, 120);

    const res = await postReconcile(page, 60);
    // A still-pending order with a payment_attempts row needs a human — reconcile must not cancel it.
    expect(await res.json()).toEqual({ settled: 0, canceled: 0, skipped: 1 });

    expect((await readOrder(id))?.status).toBe("pending");
    expect(await readVariantStock("MS-I-50")).toBe(before);
  });

  test("a young pending order survives a tiny cutoff — the gateway session floor overrides it", async ({ page }) => {
    // Regression for the latent cancel-a-live-order bug: a 1-minute cutoff must be floored to the
    // provider's session lifetime (+ margin), so an order younger than that stays pending even though
    // the shopper may still be mid-payment (verify returns null meanwhile).
    await reachSandbox(page, "i");
    const order = await readLatestOrder();
    expect(order?.status).toBe("pending");
    const id = order!.id;
    await backdateOrder(id, 20); // ~20 min old — inside the 30-min session TTL + 5-min margin

    const res = await postReconcile(page, 1); // floored to the gateway session lifetime, not 1 min
    expect(await res.json()).toEqual({ settled: 0, canceled: 0, skipped: 0 });
    expect((await readOrder(id))?.status).toBe("pending");
  });

  test("a fresh pending order is untouched with a 60-minute cutoff", async ({ page }) => {
    const before = await readVariantStock("MS-I-50");
    await reachSandbox(page, "i");
    const order = await readLatestOrder();
    expect(order?.status).toBe("pending");
    // NOT backdated — it is younger than the cutoff.

    const res = await postReconcile(page, 60);
    expect(await res.json()).toEqual({ settled: 0, canceled: 0, skipped: 0 });

    expect((await readOrder(order!.id))?.status).toBe("pending");
    expect(await readVariantStock("MS-I-50")).toBe(before);
  });

  test("an approved order whose settle never completed is recovered to paid by reconcile, stock decremented exactly once", async ({ page }) => {
    // NOTE on technique: the brief's "approve, then abort /checkout/result before settle" approach is
    // infeasible in this app — the sandbox `decide` action's redirect() RENDERS /checkout/result within
    // the SAME action request (settling server-side), with OR without client JS, so no client-side
    // abort can leave the order un-settled. Instead we approve normally (which captures the payment:
    // the provider session's outcome becomes CAPTURED), then rewind ONLY our DB to the pre-settle state.
    // This models a real captured-but-never-persisted order: a DECIDED sandbox session is retained for
    // 24h BY DESIGN (far past the reconcile floor), so reconcile's settle re-verifies it and recovers
    // the order. It exercises the real reconcile → settleOrder → gateway.verify → stock path.
    const before = await readVariantStock("MS-I-50");
    await page.goto("/en/product/i/");
    await page.getByRole("button", { name: "Add to bag", exact: true }).first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.goto("/en/checkout/");
    await fillCheckout(page);
    await page.getByTestId("checkout-pay").first().click();
    await page.waitForURL(/\/sandbox\/pay\//, { timeout: 15_000 });
    await page.getByRole("button", { name: "Approve payment" }).click();
    await page.waitForURL(/\/checkout\/result\//, { timeout: 15_000 });
    const order = await readLatestOrder();
    expect(order?.status).toBe("paid");
    const id = order!.id;
    expect(await readVariantStock("MS-I-50")).toBe(before - 1);

    // Rewind the DB to "pending, nothing settled"; the live CAPTURED session remains in server memory.
    await setVariantStock("MS-I-50", before);
    await resetOrderToPendingUnsettled(id);
    await backdateOrder(id, 120);

    const res = await postReconcile(page, 60);
    expect(await res.json()).toEqual({ settled: 1, canceled: 0, skipped: 0 });

    // Reconcile's settle recovered the live captured session: paid, stock down exactly one, one move.
    expect((await readOrder(id))?.status).toBe("paid");
    expect(await readVariantStock("MS-I-50")).toBe(before - 1);
    expect(await countSaleMoves(id)).toBe(1);
  });

  test("a LATE capture on a reconcile-canceled order is flagged (late_capture), never silently swallowed", async ({ page, browser }) => {
    // H4: reconcile cancels a stale PENDING order (no outcome chosen), then the shopper pays right at the
    // deadline — a real CAPTURE lands on a now-canceled order. settleOrder must NOT silently ack it: it
    // records the attempt (a reconcilable DB trace) + alerts, but moves NO stock (the order is terminal).
    const before = await readVariantStock("MS-I-50");
    const ref = await reachSandbox(page, "i"); // pending order; session has NO outcome yet
    const sandboxUrl = page.url(); // the hosted sandbox page for this live session
    const order = await readLatestOrder();
    expect(order?.status).toBe("pending");
    const id = order!.id;

    // Reconcile cancels the stale pending order (attempt-free, no outcome yet).
    await backdateOrder(id, 120);
    const rec = await postReconcile(page, 60);
    expect(await rec.json()).toEqual({ settled: 0, canceled: 1, skipped: 0 });
    expect((await readOrder(id))?.status).toBe("canceled");

    // The shopper pays LATE: the still-live session records CAPTURED, but nothing settles it (no return
    // visit), so the only remaining settle path is the provider's server-to-server webhook.
    await approveSessionWithoutSettling(sandboxUrl, browser);
    expect((await readOrder(id))?.status).toBe("canceled"); // still canceled — the approve settled nothing
    expect(await countCapturedAttempts(id)).toBe(0); // nothing has recorded the capture yet

    // The provider's signed webhook for that capture now lands on the CANCELED order.
    const body = JSON.stringify({ providerPaymentId: ref });
    const res = await page.request.post("/api/payments/sandbox/webhook/", {
      headers: { "x-sandbox-signature": signWebhook(body), "content-type": "application/json" },
      data: body,
    });
    // Retrying can't fix a terminal order → 200 ack. But the capture is NOT swallowed: the order stays
    // canceled, NO stock moved, NO sale move — and exactly ONE CAPTURED attempt row records the charge
    // so a human can find and refund it. (The loud operator alert is asserted from the server log.)
    expect(res.status()).toBe(200);
    expect((await readOrder(id))?.status).toBe("canceled");
    expect(await readVariantStock("MS-I-50")).toBe(before);
    expect(await countSaleMoves(id)).toBe(0);
    expect(await countCapturedAttempts(id)).toBe(1);
  });

  test("a result-page visit on a canceled order does NOT trigger the terminal verify (no attempt, stays canceled)", async ({ page, browser }) => {
    // Amplification guard: settleOrder runs on the result page BEFORE the ownership-cookie gate, for any
    // enumerable ?order= id. The terminal-order late-capture verify is therefore restricted to the
    // AUTHENTICATED webhook (verifyTerminal). A result-page GET on a canceled order whose session is
    // CAPTURED must short-circuit to "already" with NO provider round-trip — so no CAPTURED attempt is
    // recorded (if it DID verify, the live CAPTURED session would record one, exactly as the webhook test
    // above proves). Detection of this charge stays the signed webhook's job.
    const before = await readVariantStock("MS-I-50");
    await reachSandbox(page, "i");
    const sandboxUrl = page.url();
    const order = await readLatestOrder();
    const id = order!.id;
    expect(order?.status).toBe("pending");

    // Reconcile cancels the stale pending order, then the shopper's capture lands on the live session.
    await backdateOrder(id, 120);
    expect(await (await postReconcile(page, 60)).json()).toEqual({ settled: 0, canceled: 1, skipped: 0 });
    await approveSessionWithoutSettling(sandboxUrl, browser);
    expect((await readOrder(id))?.status).toBe("canceled");

    // The shopper returns to the result page. settleOrder runs server-side on this GET, but with
    // verifyTerminal defaulting FALSE it must NOT verify a terminal order.
    const resp = await page.goto(`/en/checkout/result/?order=${encodeURIComponent(id)}`);
    expect(resp?.status()).toBe(200);

    // No provider verify → no CAPTURED attempt recorded; the order is untouched (still canceled, stock as before).
    expect(await countCapturedAttempts(id)).toBe(0);
    expect((await readOrder(id))?.status).toBe("canceled");
    expect(await readVariantStock("MS-I-50")).toBe(before);
  });

  test("the in-TRANSACTION race (order canceled AFTER the lock-free verify) is also flagged late_capture", async ({ page, browser }) => {
    // H2/H4 race: settleOrder pre-reads PENDING and verifies CAPTURED with NO lock held, then takes
    // FOR UPDATE. If the order is canceled INSIDE that window, the in-tx re-check must still catch the
    // capture — not swallow it as "already". We force the exact interleaving: hold the order row locked
    // so the webhook's settle blocks at its in-tx SELECT ... FOR UPDATE (it has already pre-read pending
    // + verified CAPTURED), then cancel + commit so settle wakes to a now-CANCELED order.
    const before = await readVariantStock("MS-I-50");
    const ref = await reachSandbox(page, "i");
    const sandboxUrl = page.url();
    const order = await readLatestOrder();
    const id = order!.id;
    expect(order?.status).toBe("pending");

    // Capture recorded on the session; the (still pending) order has settled nothing yet.
    await approveSessionWithoutSettling(sandboxUrl, browser);
    expect((await readOrder(id))?.status).toBe("pending");
    expect(await countCapturedAttempts(id)).toBe(0);

    // Hold the order row FOR UPDATE so the webhook's settle parks at its in-tx lock (after its lock-free
    // pre-read + verify). A plain SELECT is not blocked, so settle's pre-read still reads "pending".
    const lock = await beginBlockingOrderLock(id);
    try {
      const body = JSON.stringify({ providerPaymentId: ref });
      const webhook = page.request.post("/api/payments/sandbox/webhook/", {
        headers: { "x-sandbox-signature": signWebhook(body), "content-type": "application/json" },
        data: body,
      });
      // Wait (deterministically, no sleeps) until settle is parked on our held lock.
      await expect.poll(() => countLockWaiters(), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
      // Cancel inside the held tx and commit — settle now wakes to a CANCELED order.
      await lock.cancelAndCommit();

      const res = await webhook;
      // In-tx re-check caught the capture on the now-canceled order: 200 ack, flagged + traced, no stock.
      expect(res.status()).toBe(200);
      expect((await readOrder(id))?.status).toBe("canceled");
      expect(await readVariantStock("MS-I-50")).toBe(before);
      expect(await countSaleMoves(id)).toBe(0);
      expect(await countCapturedAttempts(id)).toBe(1);
    } finally {
      await lock.dispose();
    }
  });

  test("the route fails closed on a missing or wrong secret", async ({ page }) => {
    const missing = await page.request.post(RECONCILE_URL, { data: {} });
    expect(missing.status()).toBe(401);
    const wrong = await page.request.post(RECONCILE_URL, {
      headers: { "x-reconcile-secret": "not-the-secret" },
      data: {},
    });
    expect(wrong.status()).toBe(401);
  });
});
