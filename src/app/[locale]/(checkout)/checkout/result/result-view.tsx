"use client";

import { OrderNotFound } from "@/components/payment/order-not-found";
import { ResultFailed } from "@/components/payment/result-failed";
import { ResultPending } from "@/components/payment/result-pending";
import { ResultSuccess } from "@/components/payment/result-success";
import type { ReturnDisplayStatus } from "@/server/payments/types";
import type { Order } from "@/store/checkout";

/**
 * Renders the server-settled order straight from the DB order's status: success (paid), a neutral
 * "confirming" state (pending), or failed/canceled. `order` is null when the id is unknown or the
 * per-order cookie token did not match it (ownership gate) — shown as "order not found". No URL
 * parsing or on-device order reading here.
 *
 * `returnStatus` is a DISPLAY-ONLY hint about the LAST attempt (from the provider `?paymentId=`): when
 * the order is still DB-pending but that attempt was DECLINED, we show the failed "try again" view
 * instead of the neutral "confirming" one. The order stays DB-pending and reconcile cleans it up — a
 * decline charges nothing, so re-entering checkout starts a fresh order and can never double-pay.
 */
export default function ResultView({
  order,
  orderId,
  returnStatus = "unknown",
}: {
  order: Order | null;
  orderId: string;
  returnStatus?: ReturnDisplayStatus;
}) {
  if (!order) return <OrderNotFound orderId={orderId} />;

  if (order.status === "paid") {
    const attempt = order.attempts.find((a) => a.result === "CAPTURED") ?? order.attempts.at(-1);
    if (attempt) return <ResultSuccess order={order} attempt={attempt} />;
  }

  // A pending order has no settled outcome yet. If the last attempt was DECLINED, show the "try again"
  // failed view (nothing was charged; the order stays DB-pending for reconcile). Otherwise it is still
  // in flight — keep the neutral "confirming" view, never a "Try again" that would start a 2nd payment.
  if (order.status === "pending") {
    if (returnStatus === "declined") {
      return <ResultFailed order={order} attempt={undefined} reason="declined" />;
    }
    return <ResultPending order={order} />;
  }

  return <ResultFailed order={order} attempt={order.attempts.at(-1)} reason={null} />;
}
