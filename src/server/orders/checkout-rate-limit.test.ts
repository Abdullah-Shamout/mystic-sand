import { describe, expect, it } from "vitest";

import { __createCheckoutLimiterForTest } from "./checkout-rate-limit";

// Unit coverage for the checkout IP limiter (single axis), mirroring contact-rate-limit.test.ts. Each
// test uses its OWN isolated limiter (its own store via the factory), so the shared in-memory prod
// singleton is never touched and specs can't poison each other. A fixed clock keeps every timestamp in
// one window.
const CLOCK = () => 1_000_000;

describe("checkout rate limiter — IP throttle + capacity eviction", () => {
  it("trips after the prod threshold (15 allowed, 16th throttled)", () => {
    const lim = __createCheckoutLimiterForTest({ now: CLOCK }); // prod default ipMax = 15
    for (let i = 0; i < 15; i++) expect(lim.recordAndCheckCheckout("buyer-ip")).toBe(false);
    expect(lim.recordAndCheckCheckout("buyer-ip")).toBe(true); // 16th is over the limit → throttled
  });

  it("counts EVERY attempt — a throttled IP stays throttled (no clear-on-success)", () => {
    const lim = __createCheckoutLimiterForTest({ ipMax: 3, now: CLOCK });
    expect(lim.recordAndCheckCheckout("V")).toBe(false); // 1
    expect(lim.recordAndCheckCheckout("V")).toBe(false); // 2
    expect(lim.recordAndCheckCheckout("V")).toBe(false); // 3 == max
    expect(lim.recordAndCheckCheckout("V")).toBe(true); //  4 > max → throttled
    expect(lim.recordAndCheckCheckout("V")).toBe(true); //  stays throttled
  });

  it("a capacity flood still ADMITS a fresh IP (careful eviction, no fail-closed lockout)", () => {
    const lim = __createCheckoutLimiterForTest({ maxKeys: 5, ipMax: 15, now: CLOCK });
    for (let i = 0; i < 200; i++) expect(lim.recordAndCheckCheckout(`ip-${i}`)).toBe(false);
    expect(lim.store.ip.map.size).toBeLessThanOrEqual(5);
    expect(lim.recordAndCheckCheckout("fresh")).toBe(false);
  });

  it("a flood can NOT reset a throttled victim IP (at/over-limit key is protected)", () => {
    const lim = __createCheckoutLimiterForTest({ maxKeys: 4, ipMax: 2, now: CLOCK });
    lim.recordAndCheckCheckout("V"); // 1
    lim.recordAndCheckCheckout("V"); // 2 == max
    expect(lim.recordAndCheckCheckout("V")).toBe(true); // 3 > max → throttled
    for (let i = 0; i < 500; i++) lim.recordAndCheckCheckout(`flood-${i}`);
    expect(lim.store.ip.map.has("V")).toBe(true);
    expect(lim.recordAndCheckCheckout("V")).toBe(true); // counter intact → still throttled
  });

  it("when every key is at/over limit, a new key fails closed and the cap is not exceeded", () => {
    const lim = __createCheckoutLimiterForTest({ maxKeys: 3, ipMax: 1, now: CLOCK });
    for (const k of ["a", "b", "c"]) {
      lim.recordAndCheckCheckout(k);
      lim.recordAndCheckCheckout(k); // 2 hits > ipMax 1 → protected
    }
    expect(lim.store.ip.map.size).toBe(3);
    expect(lim.recordAndCheckCheckout("new")).toBe(true); // fails closed — nothing evictable
    expect(lim.store.ip.map.size).toBeLessThanOrEqual(3);
    expect(lim.store.ip.map.has("new")).toBe(false);
  });
});
