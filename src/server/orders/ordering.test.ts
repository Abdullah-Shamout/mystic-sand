import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { orderingEnabled } from "./ordering";

// Proves the FAIL-CLOSED truth table of orderingEnabled(): dev/test default ON (so the rest of the
// suite is unchanged), every other environment default OFF unless ORDERING_ENABLED is exactly "true".
// APP_ENV and ORDERING_ENABLED are read at call time, so each case just sets process.env and calls.

const ENV_KEYS = ["APP_ENV", "ORDERING_ENABLED"] as const;

describe("orderingEnabled — fail-closed truth table", () => {
  let saved: Record<(typeof ENV_KEYS)[number], string | undefined>;

  beforeEach(() => {
    saved = { APP_ENV: process.env.APP_ENV, ORDERING_ENABLED: process.env.ORDERING_ENABLED };
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const set = (appEnv: string | undefined, flag: string | undefined) => {
    if (appEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = appEnv;
    if (flag === undefined) delete process.env.ORDERING_ENABLED;
    else process.env.ORDERING_ENABLED = flag;
  };

  describe("development / test → DEFAULT ON", () => {
    for (const appEnv of ["development", "test"]) {
      it(`${appEnv}: on when ORDERING_ENABLED is unset`, () => {
        set(appEnv, undefined);
        expect(orderingEnabled()).toBe(true);
      });
      it(`${appEnv}: on when ORDERING_ENABLED="true"`, () => {
        set(appEnv, "true");
        expect(orderingEnabled()).toBe(true);
      });
      it(`${appEnv}: off ONLY when ORDERING_ENABLED="false"`, () => {
        set(appEnv, "false");
        expect(orderingEnabled()).toBe(false);
      });
      it(`${appEnv}: a typo'd value is still ON (dev/test is default-on)`, () => {
        set(appEnv, "nope");
        expect(orderingEnabled()).toBe(true);
      });
    }
  });

  describe("staging / production / unset / unknown → DEFAULT OFF", () => {
    for (const appEnv of ["staging", "production", undefined, "", "Production", "development "]) {
      it(`${JSON.stringify(appEnv)}: off when ORDERING_ENABLED is unset`, () => {
        set(appEnv, undefined);
        expect(orderingEnabled()).toBe(false);
      });
      it(`${JSON.stringify(appEnv)}: off when ORDERING_ENABLED="false"`, () => {
        set(appEnv, "false");
        expect(orderingEnabled()).toBe(false);
      });
      it(`${JSON.stringify(appEnv)}: off for a typo'd/near-miss value`, () => {
        set(appEnv, "TRUE");
        expect(orderingEnabled()).toBe(false);
      });
      it(`${JSON.stringify(appEnv)}: ON only when ORDERING_ENABLED is exactly "true"`, () => {
        set(appEnv, "true");
        expect(orderingEnabled()).toBe(true);
      });
    }
  });
});
