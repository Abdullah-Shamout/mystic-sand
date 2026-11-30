import { PHASE_PRODUCTION_BUILD } from "next/constants";

import { resolveProviderName } from "@/server/payments/registry";

// Next 16 instrumentation (node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/
// instrumentation.md): `register()` runs once when a server instance starts, before it serves
// requests. We use it to REFUSE TO BOOT a misconfigured payment deployment: the sandbox adapter outside
// a sandbox-safe environment, or MyFatoorah pointed at the wrong (test vs live) endpoint for the
// environment — either of which would turn simulated/test payments into real settled orders.

export type PaymentConfigEnv = {
  PAYMENT_PROVIDER?: string;
  APP_ENV?: string;
  PAYMENT_SANDBOX_OK?: string;
  MYFATOORAH_BASE_URL?: string;
  MYFATOORAH_WEBHOOK_SECRET?: string;
};

/** Environments where the sandbox adapter is allowed to run. */
const SANDBOX_SAFE_ENVS = new Set(["development", "test", "staging"]);

/**
 * Pure, side-effect-free (it only throws). Refuses to boot a misconfigured payment deployment. The
 * effective provider is resolved through the registry's `resolveProviderName`, so this and `getGateway`
 * agree. Exported, env-injected and free of its own process.env / I/O reads so it is unit-testable.
 *
 *  - sandbox: only boots in a sandbox-safe environment, so a production boot can never silently run the
 *    payment simulator.
 *  - myfatoorah: validates the base URL host and that the test/live endpoint matches APP_ENV, so a
 *    production deploy can never settle test-card payments as real orders (and dev/staging can never
 *    charge a real card). Edge-safe — uses `new URL()` only, no node APIs.
 *  - any other provider: no boot assertion here (`getGateway` throws on an unknown provider at use).
 */
export function assertPaymentConfig(env: PaymentConfigEnv): void {
  const provider = resolveProviderName(env);

  if (provider === "sandbox") {
    const appEnv = (env.APP_ENV ?? "").trim();
    const allowed = SANDBOX_SAFE_ENVS.has(appEnv) && env.PAYMENT_SANDBOX_OK === "true";
    if (allowed) return;

    throw new Error(
      `Refusing to boot: the payment provider resolves to "sandbox", but this is not a sandbox-safe ` +
        `environment (APP_ENV="${env.APP_ENV ?? ""}", PAYMENT_SANDBOX_OK="${env.PAYMENT_SANDBOX_OK ?? ""}"). ` +
        `The sandbox adapter only boots when APP_ENV is one of development|test|staging AND ` +
        `PAYMENT_SANDBOX_OK="true". Set a real PAYMENT_PROVIDER for this environment.`,
    );
  }

  if (provider === "myfatoorah") {
    const baseUrl = (env.MYFATOORAH_BASE_URL ?? "").trim();
    if (!baseUrl) {
      throw new Error(
        `Refusing to boot: PAYMENT_PROVIDER="myfatoorah" but MYFATOORAH_BASE_URL is not set. Set it to ` +
          `the test endpoint https://apitest.myfatoorah.com (outside production) or the live Kuwait ` +
          `endpoint https://api.myfatoorah.com (production).`,
      );
    }

    let host: string;
    try {
      host = new URL(baseUrl).hostname.toLowerCase();
    } catch {
      throw new Error(
        `Refusing to boot: MYFATOORAH_BASE_URL="${baseUrl}" is not a valid URL. Set it to ` +
          `https://apitest.myfatoorah.com (test) or https://api.myfatoorah.com (live Kuwait).`,
      );
    }

    if (!host.endsWith(".myfatoorah.com")) {
      throw new Error(
        `Refusing to boot: MYFATOORAH_BASE_URL host "${host}" is not a MyFatoorah host (it must end with ` +
          `".myfatoorah.com") — this looks like a typo. Use https://apitest.myfatoorah.com (test) or ` +
          `https://api.myfatoorah.com (live Kuwait).`,
      );
    }

    const isTestHost = host === "apitest.myfatoorah.com";
    const appEnv = (env.APP_ENV ?? "").trim();

    if (appEnv === "production") {
      if (isTestHost) {
        throw new Error(
          `Refusing to boot: APP_ENV="production" but MYFATOORAH_BASE_URL points at the TEST endpoint ` +
            `(apitest.myfatoorah.com). Production must use the live Kuwait endpoint ` +
            `https://api.myfatoorah.com, or test-card payments would settle as real orders.`,
        );
      }
      if (!(env.MYFATOORAH_WEBHOOK_SECRET ?? "").trim()) {
        throw new Error(
          `Refusing to boot: APP_ENV="production" with PAYMENT_PROVIDER="myfatoorah" requires ` +
            `MYFATOORAH_WEBHOOK_SECRET to be set (the production webhook cannot be authenticated without it).`,
        );
      }
    } else if (!isTestHost) {
      throw new Error(
        `Refusing to boot: APP_ENV="${appEnv}" (non-production) but MYFATOORAH_BASE_URL host "${host}" is ` +
          `not the TEST endpoint (apitest.myfatoorah.com). Outside production the adapter must use the ` +
          `test endpoint, or it would charge real cards in dev/staging.`,
      );
    }

    return;
  }

  // Any other / unknown provider: no boot assertion here — getGateway throws on first use.
  return;
}

export async function register(): Promise<void> {
  // `register` is called in every runtime; the payment config check is a Node-runtime concern.
  // (instrumentation.ts is also compiled for the Edge runtime because proxy.ts runs on Edge.)
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // `register` can run during `next build`; the sandbox-safety gate is about real server boots, not
  // the build, so skip it there. This also keeps the DB-free production build green.
  if (process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD) return;

  assertPaymentConfig({
    PAYMENT_PROVIDER: process.env.PAYMENT_PROVIDER,
    APP_ENV: process.env.APP_ENV,
    PAYMENT_SANDBOX_OK: process.env.PAYMENT_SANDBOX_OK,
    MYFATOORAH_BASE_URL: process.env.MYFATOORAH_BASE_URL,
    MYFATOORAH_WEBHOOK_SECRET: process.env.MYFATOORAH_WEBHOOK_SECRET,
  });
}
