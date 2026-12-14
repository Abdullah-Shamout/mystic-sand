import "server-only";

/**
 * Whether online ordering — the money path (checkout + every payment entry) — is enabled.
 *
 * FAIL CLOSED by design. Outside explicit dev/test, ordering is OFF unless ORDERING_ENABLED is
 * EXACTLY "true". A missing, empty or typo'd ORDERING_ENABLED on the production server therefore
 * leaves ordering OFF — a stray "on" would expose a live payment button before the payment provider
 * (MyFatoorah) is activated, which is exactly what this soft-launch gate must never allow.
 *
 *   - APP_ENV development | test → DEFAULT ON (ORDERING_ENABLED !== "false"), so local dev and the
 *     whole unit + E2E suite (which run under APP_ENV=test) keep their existing behaviour. Set
 *     ORDERING_ENABLED=false to explicitly turn it off even there.
 *   - anything else (staging, production, unset, any other value) → DEFAULT OFF
 *     (ORDERING_ENABLED === "true"): only an explicit, exact "true" turns it on.
 *
 * Read at CALL time (never cached at module scope), so flipping ORDERING_ENABLED + restarting the
 * server flips ordering with no rebuild.
 */
export function orderingEnabled(): boolean {
  const appEnv = process.env.APP_ENV;
  if (appEnv === "development" || appEnv === "test") {
    return process.env.ORDERING_ENABLED !== "false";
  }
  return process.env.ORDERING_ENABLED === "true";
}
