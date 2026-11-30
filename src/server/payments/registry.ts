import { createMyFatoorahGateway } from "./myfatoorah";
import { sandboxGateway } from "./sandbox";
import type { PaymentGateway } from "./types";

/**
 * Normalizes the effective provider name from an env-shaped object. The boot assertion
 * (src/instrumentation.ts) reuses this so it and the registry always agree on which provider is in
 * effect. Pure: it reads only the object passed in (defaulting to process.env), so
 * `assertPaymentConfig` can pass its own env and stay side-effect-free.
 *
 * An empty string is treated as unset (the DB-free build passes `PAYMENT_PROVIDER=`), so both an
 * absent and a blank value resolve to the "sandbox" default.
 */
export function resolveProviderName(
  env: { [key: string]: string | undefined } = process.env,
): string {
  return (env.PAYMENT_PROVIDER ?? "").trim() || "sandbox";
}

// Lazy, memoized MyFatoorah instance. Built on first resolve (request time), NOT at module load — this
// file is imported by instrumentation.ts on the Edge runtime, which must never read env or throw here.
let myFatoorahGateway: PaymentGateway | undefined;

/**
 * Resolves (and memoizes) the MyFatoorah gateway from env. FAILS LOUD: a missing MYFATOORAH_API_KEY or
 * MYFATOORAH_BASE_URL throws, because running a money provider half-configured is worse than not booting.
 * MYFATOORAH_WEBHOOK_SECRET may be empty here — parseWebhook fails closed when it is unset.
 */
function resolveMyFatoorahGateway(): PaymentGateway {
  if (myFatoorahGateway) return myFatoorahGateway;
  const apiKey = (process.env.MYFATOORAH_API_KEY ?? "").trim();
  const baseUrl = (process.env.MYFATOORAH_BASE_URL ?? "").trim();
  const webhookSecret = (process.env.MYFATOORAH_WEBHOOK_SECRET ?? "").trim();
  if (!apiKey || !baseUrl) {
    throw new Error(
      `MyFatoorah is the active payment provider but MYFATOORAH_API_KEY and/or MYFATOORAH_BASE_URL is ` +
        `not set. Set both (test base URL https://apitest.myfatoorah.com, live Kuwait ` +
        `https://api.myfatoorah.com).`,
    );
  }
  if (!baseUrl.toLowerCase().startsWith("https://")) {
    throw new Error(
      `MYFATOORAH_BASE_URL must start with https:// (got "${baseUrl}"). An http:// base URL would send ` +
        `the Bearer API key over the network in cleartext.`,
    );
  }
  myFatoorahGateway = createMyFatoorahGateway({ apiKey, baseUrl, webhookSecret });
  return myFatoorahGateway;
}

/**
 * Resolves the active payment adapter from `process.env.PAYMENT_PROVIDER` (default "sandbox").
 * Throws on an unknown provider so a typo fails loudly rather than silently falling back.
 */
export function getGateway(): PaymentGateway {
  const name = resolveProviderName();
  switch (name) {
    case "sandbox":
      return sandboxGateway;
    case "myfatoorah":
      return resolveMyFatoorahGateway();
    default:
      throw new Error(
        `Unknown PAYMENT_PROVIDER "${name}". Supported providers: "sandbox", "myfatoorah".`,
      );
  }
}

/** Clears the memoized MyFatoorah instance so a unit test can re-resolve it under changed env. */
export function __resetPaymentRegistryForTest(): void {
  myFatoorahGateway = undefined;
}
