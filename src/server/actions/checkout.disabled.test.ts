import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initiateCheckout } from "./checkout";

// Proves the server BACKSTOP of the soft-launch ordering gate: when ordering is disabled,
// initiateCheckout refuses with { ok: false, error: "disabled" } at the very top of the action —
// BEFORE any rate-limit, validation, DB read or payment-provider call. We can assert that here with
// NO database and NO request context precisely because the gate returns first: this input would
// otherwise reach getDb()/headers()/cookies(). Toggled purely via process.env (orderingEnabled()
// reads it at call time).
//
// The ON case is left to the E2E suite (which runs a real DB + request context under APP_ENV=test,
// where ordering defaults ON); unit-testing a successful checkout here would require stubbing the
// whole DB + headers + payment stack, which these boundary tests deliberately avoid.

const SAMPLE = {
  lines: [{ sku: "ms-001", qty: 1 }],
  promoCode: null,
  details: {} as never,
  locale: "en" as const,
};

describe("initiateCheckout — ordering disabled backstop", () => {
  let savedAppEnv: string | undefined;
  let savedFlag: string | undefined;

  beforeEach(() => {
    savedAppEnv = process.env.APP_ENV;
    savedFlag = process.env.ORDERING_ENABLED;
  });

  afterEach(() => {
    if (savedAppEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = savedAppEnv;
    if (savedFlag === undefined) delete process.env.ORDERING_ENABLED;
    else process.env.ORDERING_ENABLED = savedFlag;
  });

  it("refuses with error 'disabled' when ordering is turned off (dev/test override)", async () => {
    process.env.APP_ENV = "test";
    process.env.ORDERING_ENABLED = "false";
    await expect(initiateCheckout(SAMPLE)).resolves.toEqual({ ok: false, error: "disabled" });
  });

  it("refuses with error 'disabled' in a fail-closed env (production, flag unset)", async () => {
    process.env.APP_ENV = "production";
    delete process.env.ORDERING_ENABLED;
    await expect(initiateCheckout(SAMPLE)).resolves.toEqual({ ok: false, error: "disabled" });
  });
});
