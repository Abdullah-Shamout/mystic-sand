import { describe, expect, it } from "vitest";

import { assertPaymentConfig } from "./instrumentation";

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
