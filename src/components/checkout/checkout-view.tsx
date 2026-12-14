"use client";

import { useMounted } from "@/lib/hooks";
import { useLiveCatalog, useOrderingEnabled } from "@/lib/live";
import { priceLines } from "@/lib/pricing";
import { useBag } from "@/store/bag";
import { CheckoutFlow } from "./checkout-flow";
import { CheckoutComingSoon, CheckoutEmpty, CheckoutSkeleton } from "./checkout-states";

/**
 * The saved bag and draft live in localStorage: show a skeleton until they have loaded.
 * A bag holding only products that are no longer sold counts as empty here.
 *
 * Soft-launch gate: when ordering is disabled (orderingEnabled() is false on the server), the whole
 * checkout/payment flow — including the Apple Pay sheet and express button embedded in CheckoutFlow —
 * is replaced by the "coming soon" notice. The server action enforces this regardless of the UI.
 */
export function CheckoutView() {
  const mounted = useMounted();
  const ordering = useOrderingEnabled();
  const catalog = useLiveCatalog();
  const hasItems = useBag((s) => priceLines(s.lines, catalog).priced.length > 0);
  // orderingEnabled is server-sourced (agrees on SSR + first client render), so this gate is safe to
  // check before the mounted skeleton — a disabled store never flashes the checkout form.
  if (!ordering) return <CheckoutComingSoon />;
  if (!mounted) return <CheckoutSkeleton />;
  if (!hasItems) return <CheckoutEmpty />;
  return <CheckoutFlow />;
}
