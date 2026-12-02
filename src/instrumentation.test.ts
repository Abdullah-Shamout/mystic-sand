import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { assertPaymentConfig, assertSecureCookies, assertSessionSecret } from "./instrumentation";

// Boot-guard coverage for assertPaymentConfig (the instrumentation `register()` payment check). The
// function is pure and env-injected, so these are fast unit tests with no process.env mutation.

const LIVE = "https://api.myfatoorah.com"; // live Kuwait endpoint
const TEST = "https://apitest.myfatoorah.com"; // shared test endpoint

describe("assertPaymentConfig — sandbox (unchanged by the MyFatoorah guard)", () => {
  it("allows sandbox in a sandbox-safe env with the opt-in", () => {
    expect(() =>
      assertPaymentConfig({ PAYMENT_PROVIDER: "sandbox", APP_ENV: "test", PAYMENT_SANDBOX_OK: "true" }),
    ).not.toThrow();
  });
  it("refuses sandbox in production", () => {
    expect(() =>
      assertPaymentConfig({ PAYMENT_PROVIDER: "sandbox", APP_ENV: "production", PAYMENT_SANDBOX_OK: "true" }),
    ).toThrow(/sandbox/);
  });
  it("refuses sandbox without the opt-in", () => {
    expect(() => assertPaymentConfig({ PAYMENT_PROVIDER: "sandbox", APP_ENV: "test" })).toThrow(/sandbox/);
  });
  it("defaults an empty provider to sandbox (and refuses it in production)", () => {
    expect(() => assertPaymentConfig({ PAYMENT_PROVIDER: "", APP_ENV: "production" })).toThrow(/sandbox/);
  });
});

describe("assertPaymentConfig — myfatoorah boot guard (C1 + M6-boot)", () => {
  it("production + live host + webhook secret → OK", () => {
    expect(() =>
      assertPaymentConfig({
        PAYMENT_PROVIDER: "myfatoorah",
        APP_ENV: "production",
        MYFATOORAH_BASE_URL: LIVE,
        MYFATOORAH_WEBHOOK_SECRET: "a-real-portal-secret",
      }),
    ).not.toThrow();
  });

  it("production + TEST host → throws (test-card payments would settle real orders)", () => {
    expect(() =>
      assertPaymentConfig({
        PAYMENT_PROVIDER: "myfatoorah",
        APP_ENV: "production",
        MYFATOORAH_BASE_URL: TEST,
        MYFATOORAH_WEBHOOK_SECRET: "s",
      }),
    ).toThrow(/TEST endpoint/);
  });

  it("production + live host + NO webhook secret → throws", () => {
    expect(() =>
      assertPaymentConfig({ PAYMENT_PROVIDER: "myfatoorah", APP_ENV: "production", MYFATOORAH_BASE_URL: LIVE }),
    ).toThrow(/WEBHOOK_SECRET/);
  });

  it("non-production + test host → OK", () => {
    expect(() =>
      assertPaymentConfig({ PAYMENT_PROVIDER: "myfatoorah", APP_ENV: "staging", MYFATOORAH_BASE_URL: TEST }),
    ).not.toThrow();
  });

  it("non-production + LIVE host → throws (would charge real cards in dev/staging)", () => {
    expect(() =>
      assertPaymentConfig({ PAYMENT_PROVIDER: "myfatoorah", APP_ENV: "staging", MYFATOORAH_BASE_URL: LIVE }),
    ).toThrow(/non-production/);
  });

  it("a non-myfatoorah.com host → throws (typo guard)", () => {
    expect(() =>
      assertPaymentConfig({
        PAYMENT_PROVIDER: "myfatoorah",
        APP_ENV: "production",
        MYFATOORAH_BASE_URL: "https://evil.example.com",
        MYFATOORAH_WEBHOOK_SECRET: "s",
      }),
    ).toThrow(/MyFatoorah host/);
  });

  it("an empty base URL → throws", () => {
    expect(() =>
      assertPaymentConfig({ PAYMENT_PROVIDER: "myfatoorah", APP_ENV: "production", MYFATOORAH_WEBHOOK_SECRET: "s" }),
    ).toThrow(/MYFATOORAH_BASE_URL/);
  });

  it("an invalid URL → throws", () => {
    expect(() =>
      assertPaymentConfig({
        PAYMENT_PROVIDER: "myfatoorah",
        APP_ENV: "production",
        MYFATOORAH_BASE_URL: "not a url",
        MYFATOORAH_WEBHOOK_SECRET: "s",
      }),
    ).toThrow(/not a valid URL/);
  });
});

describe("assertSecureCookies — production cookie-Secure boot guard (1a)", () => {
  it("APP_ENV exactly \"production\" → OK (cookie writers force Secure)", () => {
    expect(() => assertSecureCookies({ APP_ENV: "production" })).not.toThrow();
  });

  it("a non-production env → OK (nothing to assert)", () => {
    for (const APP_ENV of ["development", "test", "staging", "", undefined]) {
      expect(() => assertSecureCookies({ APP_ENV })).not.toThrow();
    }
  });

  it("APP_ENV with trailing whitespace → throws (payments trim but cookies compare raw)", () => {
    // "production " boots AS production for the payment guard (which trims) while the cookie writers see
    // `"production " !== "production"` and fall back to proto-only — the exact gap this guard closes.
    expect(() => assertSecureCookies({ APP_ENV: "production " })).toThrow(/APP_ENV=production exactly/);
    expect(() => assertSecureCookies({ APP_ENV: " production" })).toThrow(/Secure/);
    expect(() => assertSecureCookies({ APP_ENV: "production\r" })).toThrow(/Secure/);
  });

  it("APP_ENV with the wrong casing → throws (raw cookie comparison is case-sensitive)", () => {
    expect(() => assertSecureCookies({ APP_ENV: "Production" })).toThrow(/Secure/);
    expect(() => assertSecureCookies({ APP_ENV: "PRODUCTION" })).toThrow(/Secure/);
  });
});

describe("assertSessionSecret — placeholder/length boot guard (1b)", () => {
  // A realistic high-entropy secret (>= 32 chars, no placeholder marker).
  const REAL = "k3n8Qv2pLx9fWd7aZr4tYbN1mJcH6sUoEgIl0PqA";
  // The throwaway CI/Playwright value — a legitimate (non-production) secret that MUST pass.
  const CI = "test-secret-not-for-production-aaaaaaaaaaaaaaaaaaaaaaaa";

  it("a real high-entropy secret → OK", () => {
    expect(() => assertSessionSecret({ SESSION_SECRET: REAL })).not.toThrow();
  });

  it("the CI/Playwright throwaway secret → OK (not a placeholder; contains 'secret'/'test' but no marker)", () => {
    expect(() => assertSessionSecret({ SESSION_SECRET: CI })).not.toThrow();
  });

  it("missing or shorter than 32 chars → throws", () => {
    expect(() => assertSessionSecret({ SESSION_SECRET: undefined })).toThrow(/missing or shorter/);
    expect(() => assertSessionSecret({ SESSION_SECRET: "too-short" })).toThrow(/missing or shorter/);
    expect(() => assertSessionSecret({ SESSION_SECRET: "CHANGE_ME" })).toThrow(/missing or shorter/);
  });

  it("a 40+-char placeholder that passes the length check → throws (closes the length-only gap)", () => {
    // 57 chars — the committed .env.production.example value; length-only would have let it through.
    expect(() =>
      assertSessionSecret({ SESSION_SECRET: "replace-with-a-long-random-string-of-at-least-32-characters" }),
    ).toThrow(/placeholder/);
    // Other markers, case- and separator-insensitive, all >= 32 chars.
    expect(() => assertSessionSecret({ SESSION_SECRET: "change-me-change-me-change-me-change-me" })).toThrow(/placeholder/);
    expect(() => assertSessionSecret({ SESSION_SECRET: "YOUR_SECRET_YOUR_SECRET_YOUR_SECRET!!" })).toThrow(/placeholder/);
    expect(() => assertSessionSecret({ SESSION_SECRET: "example-example-example-example-example" })).toThrow(/placeholder/);
    expect(() => assertSessionSecret({ SESSION_SECRET: "placeholder-placeholder-placeholder12" })).toThrow(/placeholder/);
  });

  it("the committed example files' SESSION_SECRET values are rejected (drift guard)", () => {
    // Read the real SESSION_SECRET= line from each committed example so a future edit that bumps the
    // placeholder to >= 32 chars without a reject marker fails here instead of shipping a bootable key.
    for (const file of [".env.example", ".env.production.example"]) {
      const text = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");
      const match = text.match(/^SESSION_SECRET=(.*)$/m);
      expect(match, `${file} has a SESSION_SECRET= line`).toBeTruthy();
      const value = match![1].trim();
      expect(() => assertSessionSecret({ SESSION_SECRET: value }), `${file} SESSION_SECRET is a placeholder`).toThrow();
    }
  });
});
