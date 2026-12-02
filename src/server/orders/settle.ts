import "server-only";

import { and, asc, eq, gte, inArray, sql } from "drizzle-orm";
import { after } from "next/server";

import { getDb, schema, type Db } from "@/server/db";
import type { OrderStatus } from "@/server/db/schema";
import { logger } from "@/server/log";
import { getNotifier, safeNotify } from "@/server/notify/registry";
import type { OrderNotification } from "@/server/notify/types";
import { getGateway } from "@/server/payments/registry";
import type { VerifyResult } from "@/server/payments/types";

// Settles a payment against its order. Called from BOTH the /checkout/result render (the only settle
// path the webhook-less sandbox has) AND the provider webhook. It must therefore be IDEMPOTENT and
// ATOMIC: calling it twice (return URL AND webhook, or a refresh) decrements stock exactly once.
//
// SHAPE (H2 — never hold a DB lock across the provider round-trip):
//   1. A PRE-LOCK read of the order (no lock) decides whether a network verify() is even needed:
//        • status "paid" (incl. oversold)     → "already", NO verify (a webhook retry stays cheap).
//        • no providerPaymentId               → "pending" (if still pending) / "already" (if terminal).
//   2. verify() the payment with the provider OUTSIDE any transaction — the real gateway's verify is a
//      ≤15s HTTP round-trip, so holding a FOR UPDATE row lock + a pool connection across it would stall
//      DB consumers under a latency spike. A verify() THROW PROPAGATES out of settleOrder (the webhook
//      route turns it into a 500 → provider retry; the result page logs it and renders DB state); it is
//      NEVER swallowed into "pending". A `null` is the provider's positive "no decision yet".
//   3a. If the pre-lock read already showed a TERMINAL non-paid order (canceled/failed): verify ONLY
//       when the caller passed verifyTerminal (the authenticated webhook) — otherwise return "already"
//       with no round-trip. A CAPTURED verify → a LATE capture landed on a dead order (H4): record the
//       attempt + alert, no stock. (The result page / reconcile never trigger this verify.)
//   3b. If still pending and verify is `null` → "pending", no writes.
//   4. Otherwise open a SHORT transaction: SELECT ... FOR UPDATE the order, re-check it, apply writes:
//        • IDEMPOTENCY ANCHOR: the in-tx FOR UPDATE + `status === "pending"` re-check. A concurrent
//          second settle blocks on FOR UPDATE, then reads the now-non-pending status and returns
//          "already" (exactly one stock decrement across return-URL + webhook + refresh).
//        • Re-confirm order.providerPaymentId is UNCHANGED from the pre-lock read — the verify we hold
//          was fetched against that id. It is set once at checkout and never changes; if it somehow
//          differs we bail ("already") rather than apply a verify for a DIFFERENT payment.
//        • H4 (race): the lock-free verify window lets reconcile cancel the order AFTER the pre-read saw
//          "pending" but BEFORE we take the lock. A CAPTURED verify now applying to a canceled/failed
//          order is the same late-capture-on-a-dead-order hazard — flag it, never swallow it as "already".
//        • Bind the payment to THIS order (verify.raw.orderId === order.id), the amount+currency check,
//          insertAttempt() on every path that has a verified payment, the oversold handling.
//
// The transaction returns the OUTCOME plus — on a transitioning capture only — the minimal payload a
// notification needs. The notification is fired AFTER the commit (never inside the tx: a rolled-back
// settle must not notify), exactly once per order (a later settle returns "already" before the tx body,
// so it carries no payload).
//
// It deliberately does NOT invalidate the "catalog" cache: updateTag is Server-Action-only and
// revalidateTag throws during a page render. The webhook route handler revalidates after a capture;
// the render path lets the storefront stock lag to the CATALOG_REVALIDATE backstop (documented).

export type SettleOutcome =
  | "paid" // captured and fully fulfilled — stock decremented
  | "oversold" // captured but a line could not be fulfilled — paid + oversold flag + alert
  | "failed" // NOT CAPTURED
  | "canceled" // CANCELED
  | "already" // already settled on a prior call — idempotent no-op
  | "pending" // provider has no decision yet (verify null) — no writes
  | "mismatch" // payment disagreed with the order (amount / currency / binding) — alert; attempt recorded, no stock move
  | "late_capture" // a CAPTURED payment landed on an already-terminal (canceled/failed) order — alert; attempt recorded, NO stock move
  | "notfound"; // unknown order id

/** The transaction's result: the outcome, plus the notification payload on a transitioning capture. */
type SettleResult = { outcome: SettleOutcome; notify?: OrderNotification };

/** A transaction handle, as drizzle hands it to the db.transaction() callback. */
type SettleTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** True when the outcome moved stock (the webhook should then expire the storefront catalog cache).
 * "late_capture" is deliberately FALSE: a late capture on a terminal order records a trace + alerts but
 * never moves stock, so it must not trigger a catalog revalidate. */
export function settleChangedStock(outcome: SettleOutcome): boolean {
  return outcome === "paid" || outcome === "oversold";
}

/** The payment_attempts row for a verified payment. Field names mirror the columns so it is a direct
 * copy; onConflictDoNothing(provider, providerPaymentId) keeps every insert idempotent. */
function buildAttemptRow(provider: string, verify: VerifyResult, orderId: string, now: Date) {
  return {
    orderId,
    provider,
    providerPaymentId: verify.providerPaymentId,
    trackId: verify.trackId ?? null,
    tranId: verify.tranId ?? null,
    ref: verify.ref ?? null,
    auth: verify.auth ?? null,
    bankId: verify.bankId ?? null,
    result: verify.result,
    amountFils: verify.amountFils,
    raw: verify.raw ?? null,
    verifiedAt: now,
  };
}

/**
 * H4 — a CAPTURED payment confirmed AGAINST an order already in a terminal NON-PAID state
 * (canceled/failed): the shopper paid right at the reconcile deadline, or a late capture flipped a
 * prior non-capture. The money moved onto a DEAD order, so a human must reconcile (refund / contact).
 * We do two things and NEVER move stock (the order is terminal):
 *   • record the payment attempt (onConflictDoNothing) so the charge leaves a reconcilable DB trace.
 *     `attemptRecorded` reports whether THIS call wrote the row — a prior settle/webhook may already
 *     hold one for this provider payment id (then the insert is a no-op), but the alert still fires
 *     either way; it is NEVER gated on the insert having written a row, and repeat alerts are fine; and
 *   • raise a LOUD operator alert (logger.error — pages a human, not the shopper).
 * The webhook route additionally reacts to the "late_capture" outcome (see route.ts).
 */
async function recordLateCapture(
  tx: SettleTx,
  orderId: string,
  status: OrderStatus,
  provider: string,
  verify: VerifyResult,
): Promise<SettleResult> {
  const inserted = await tx
    .insert(schema.paymentAttempts)
    .values(buildAttemptRow(provider, verify, orderId, new Date()))
    .onConflictDoNothing({
      target: [schema.paymentAttempts.provider, schema.paymentAttempts.providerPaymentId],
    })
    .returning({ id: schema.paymentAttempts.id });
  logger.error(
    {
      event: "late_capture_on_terminal_order",
      orderId,
      status,
      providerPaymentId: verify.providerPaymentId,
      amountFils: verify.amountFils,
      attemptRecorded: inserted.length > 0,
    },
    "settleOrder: a CAPTURED payment landed on an order already in a terminal non-paid state — a human must reconcile (refund / contact the customer)",
  );
  return { outcome: "late_capture" };
}

export async function settleOrder(
  orderId: string,
  opts?: { verifyTerminal?: boolean },
): Promise<SettleOutcome> {
  if (!orderId) return "notfound";
  const gateway = getGateway();
  const db = getDb();

  // STEP 1 — a PRE-LOCK read decides whether a network verify() is even needed, WITHOUT holding a row
  // lock or a pool connection across the (up to ~15s) provider round-trip (H2). The authoritative
  // re-read + re-check happens later under FOR UPDATE.
  const [pre] = await db
    .select({ status: schema.orders.status, providerPaymentId: schema.orders.providerPaymentId })
    .from(schema.orders)
    .where(eq(schema.orders.id, orderId))
    .limit(1);
  if (!pre) return "notfound";

  // A settled capture (status "paid", with or without the oversold flag — there is no separate
  // "oversold" DB status) is terminal-PAID. A webhook RETRY on it must stay CHEAP: return "already"
  // with NO verify() round-trip (H4: do not verify() on every already-settled call).
  if (pre.status === "paid") return "already";

  // No payment was ever initiated (or the id is gone) — nothing to verify. A still-pending order stays
  // pending; a terminal order with no payment id is already done.
  if (!pre.providerPaymentId) return pre.status === "pending" ? "pending" : "already";

  // A TERMINAL non-paid order (canceled/failed) is verified for a LATE capture ONLY by the AUTHENTICATED
  // webhook (verifyTerminal). Every other caller — the result page (settle runs BEFORE the ownership
  // cookie gate, on an enumerable ?order= id) and reconcile — returns "already" here with NO provider
  // round-trip, so a terminal order can never amplify into a ≤15s verify() on an unauthenticated,
  // enumerable endpoint. The in-tx race catch below still protects EVERY caller (it reuses a verify the
  // pending path already fetched, so it adds no round-trip). A forged webhook can't set verifyTerminal.
  // NOTE: this closes the TERMINAL-order amplification only. A PENDING order is still verified by the
  // unauthenticated result page (the common case) — that surface is NOT closed here; it is bounded by the
  // Phase-9 per-IP reverse-proxy rate cap, not by this gate.
  if (pre.status !== "pending" && !opts?.verifyTerminal) return "already";

  // STEP 2 — verify OUTSIDE any transaction (H2). A THROW here PROPAGATES out of settleOrder; it is
  // NEVER swallowed into "pending". `null` is the provider's positive "no decision yet".
  const verify = await gateway.verify({ providerPaymentId: pre.providerPaymentId });

  // STEP 3a — the pre-read already shows a TERMINAL non-paid order (canceled/failed). Only here (never
  // on a "paid" order, guarded above) do we spend a verify() to catch a LATE capture (H4). A CAPTURED
  // result must be flagged + traced, never silently acked away.
  if (pre.status !== "pending") {
    if (verify && verify.result === "CAPTURED") {
      const { outcome } = await db.transaction((tx) =>
        recordLateCapture(tx, orderId, pre.status, gateway.provider, verify),
      );
      return outcome;
    }
    return "already"; // no decision (null) or a non-capture — nothing new on an already-terminal order
  }

  // STEP 3b — pending + no decision yet → no writes.
  if (!verify) return "pending";
  const decided = verify; // non-null for the rest of the function (const narrowing holds in the closure)

  // STEP 4 — a SHORT transaction: re-read the order FOR UPDATE, re-check it, and apply the writes for
  // the verify we fetched above. The FOR UPDATE + status re-check is the IDEMPOTENCY ANCHOR.
  const result: SettleResult = await db.transaction(async (tx): Promise<SettleResult> => {
    const [order] = await tx
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1)
      .for("update");
    if (!order) return { outcome: "notfound" };

    // Bind the verify we fetched OUTSIDE the lock to the order's CURRENT payment id. It is set once at
    // checkout and never changes; a difference means we hold a verify for a DIFFERENT payment — never
    // apply it. Return "already" (reconcile SKIPS "already"; "pending" would let reconcile cancel an
    // order whose current payment we never verified).
    if (!order.providerPaymentId || order.providerPaymentId !== pre.providerPaymentId) {
      logger.error(
        { event: "settle_payment_id_changed", orderId: order.id, preId: pre.providerPaymentId, nowId: order.providerPaymentId },
        "settleOrder: order.providerPaymentId changed under an in-flight verify — not applying a stale verify",
      );
      return { outcome: "already" };
    }

    // Idempotency anchor: once the order has left "pending" it is settled. A concurrent second settle
    // blocks on FOR UPDATE until the first commits, then reads the updated status here and returns.
    if (order.status !== "pending") {
      // H4 (race window): the ~15s verify above runs with NO lock, so reconcile can cancel this order
      // AFTER our pre-read saw "pending" but BEFORE we took the lock. A CAPTURED verify now applying to
      // a canceled/failed order is the SAME late-capture-on-a-dead-order hazard — flag it, never "already".
      if ((order.status === "canceled" || order.status === "failed") && decided.result === "CAPTURED") {
        return recordLateCapture(tx, order.id, order.status, gateway.provider, decided);
      }
      return { outcome: "already" };
    }

    // Build the attempt row up front and record it on EVERY path that has a verified payment — including
    // a binding or amount/currency MISMATCH. A captured-but-mismatched payment must leave a reconcilable
    // record (the shopper may have been charged); onConflictDoNothing(provider, providerPaymentId) keeps
    // it idempotent so a later webhook/return for the same payment never double-inserts.
    const now = new Date();
    const attemptRow = buildAttemptRow(gateway.provider, decided, order.id, now);
    const insertAttempt = () =>
      tx
        .insert(schema.paymentAttempts)
        .values(attemptRow)
        .onConflictDoNothing({
          target: [schema.paymentAttempts.provider, schema.paymentAttempts.providerPaymentId],
        });

    // Bind the payment to THIS order before trusting its outcome. The sandbox carries the order id in
    // raw.orderId; a real provider returns a merchant reference. A mismatch is a security anomaly — but
    // we still record the attempt (above) so a captured, mis-bound payment is never left with no trace.
    const boundOrderId = typeof decided.raw?.orderId === "string" ? decided.raw.orderId : null;
    if (boundOrderId !== order.id) {
      await insertAttempt();
      logger.error(
        { event: "payment_binding_mismatch", orderId: order.id, providerPaymentId: order.providerPaymentId, boundOrderId },
        "settleOrder: payment does not bind to this order",
      );
      return { outcome: "mismatch" };
    }

    // Declined / canceled is terminal: record the attempt, set the status, never touch stock.
    if (decided.result !== "CAPTURED") {
      await insertAttempt();
      const status = decided.result === "CANCELED" ? "canceled" : "failed";
      await tx.update(schema.orders).set({ status, finalizedAt: now }).where(eq(schema.orders.id, order.id));
      return { outcome: status };
    }

    // CAPTURED — money moved. The amount + currency MUST match the server-repriced total. Record the
    // attempt first so a mismatched capture (possibly a real charge) is reconcilable, then alert.
    if (decided.amountFils !== order.totalFils || decided.currency !== "KWD") {
      await insertAttempt();
      logger.error(
        { event: "payment_amount_mismatch", orderId: order.id, expectedFils: order.totalFils, gotFils: decided.amountFils, currency: decided.currency },
        "settleOrder: captured amount/currency does not match order total",
      );
      return { outcome: "mismatch" };
    }

    await insertAttempt();

    // Fold the order's lines to a qty-per-sku (an order never has two lines of one sku, but be safe).
    const lines = await tx
      .select({ sku: schema.orderLines.sku, qty: schema.orderLines.qty })
      .from(schema.orderLines)
      .where(eq(schema.orderLines.orderId, order.id));
    const needBySku = new Map<string, number>();
    for (const l of lines) needBySku.set(l.sku, (needBySku.get(l.sku) ?? 0) + l.qty);
    const skus = [...needBySku.keys()].sort((a, b) => a.localeCompare(b));

    // Lock the variant rows up front, in sku order, so two concurrent settlements can never deadlock.
    const variantRows =
      skus.length === 0
        ? []
        : await tx
            .select({ id: schema.variants.id, sku: schema.variants.sku })
            .from(schema.variants)
            .where(inArray(schema.variants.sku, skus))
            .orderBy(asc(schema.variants.sku))
            .for("update");
    const idBySku = new Map(variantRows.map((v) => [v.sku, v.id]));

    let oversold = false;
    for (const sku of skus) {
      const qty = needBySku.get(sku)!;
      const variantId = idBySku.get(sku);
      if (!variantId) {
        oversold = true; // the variant was deleted since checkout — cannot fulfil this line
        continue;
      }
      // Guarded decrement: the WHERE stock >= qty makes an under-stocked line a no-op (rowCount 0),
      // never a negative stock (the CHECK would abort the whole tx).
      const decremented = await tx
        .update(schema.variants)
        .set({ stock: sql`${schema.variants.stock} - ${qty}` })
        .where(and(eq(schema.variants.id, variantId), gte(schema.variants.stock, qty)))
        .returning({ id: schema.variants.id });
      if (decremented.length === 0) {
        oversold = true;
        continue;
      }
      await tx.insert(schema.inventoryMoves).values({ variantId, delta: -qty, reason: "sale", orderId: order.id });
    }

    await tx
      .update(schema.orders)
      .set({ status: "paid", oversold, paidAt: now, finalizedAt: now })
      .where(eq(schema.orders.id, order.id));

    // The notification payload is built from the POST-settle LOCAL `oversold` — order.oversold is the
    // stale pre-settle value (false). Name comes from the frozen checkout details snapshot.
    const notify: OrderNotification = {
      id: order.id,
      phoneE164: order.phoneE164,
      name: order.details.name,
      totalFils: order.totalFils,
      oversold,
      locale: order.locale,
    };

    if (oversold) {
      logger.error(
        { event: "order_oversold", orderId: order.id },
        "settleOrder: captured payment could not be fully fulfilled — marked paid+oversold (cannot un-charge)",
      );
      return { outcome: "oversold", notify };
    }
    return { outcome: "paid", notify };
  });

  // Fire the notification AFTER the commit, never inside the tx — a rolled-back settle must not notify.
  // Only a transitioning capture ("paid"/"oversold") attaches a payload, and a later settle returns
  // "already" before the tx body runs, so this fires EXACTLY once per order. safeNotify swallows any
  // channel error: a notification must never break the (already-committed) settle.
  //
  // DEFER past the response with Next's after(): a real email adapter's provider latency would otherwise
  // land on the shopper's /checkout/result render AND the webhook/reconcile response (settle.ts is
  // awaited by all three, which are request-scoped). The adapter still hard-bounds each send, so the
  // deferred work can't run unbounded either. If after() is ever unavailable (a non-request caller), fall
  // back to awaiting inline so the (best-effort) notification is never silently dropped.
  if (result.notify && (result.outcome === "paid" || result.outcome === "oversold")) {
    const notify = result.notify;
    try {
      after(() => safeNotify(() => getNotifier().orderPaid(notify)));
    } catch {
      await safeNotify(() => getNotifier().orderPaid(notify));
    }
  }
  return result.outcome;
}
