// Pure, dependency-free SESSION_SECRET validation, shared by the jose key loader
// (src/server/auth/jwt.ts, which runs on BOTH the Node and Edge runtimes, so this module stays
// import-free and Edge-safe) and the instrumentation boot guard (src/instrumentation.ts), so the lazy
// loader and the loud boot check agree on exactly one rule.
//
// The secret signs the session cookie. It must be present, long enough to be a real HMAC key, AND not a
// known placeholder: `.env.example` / `.env.production.example` ship stand-ins, and an unedited copy must
// never sign real sessions with a committed, publicly-known key. The production example string
// ("replace-with-a-long-random-string-of-at-least-32-characters") is 57 chars, so the length floor alone
// would let it through — hence the placeholder screen below.

export const SESSION_SECRET_MIN_LENGTH = 32;

// Collapsed-and-lowercased markers of a placeholder / example value. Hyphens, underscores and spaces are
// stripped before matching, so "replace-with", "REPLACE_WITH" and "replace with" all match "replacewith".
// Deliberately NOT a bare "secret" or "test": the CI throwaway
// "test-secret-not-for-production-aaaa…" is a legitimate (if non-production) value and must pass.
const PLACEHOLDER_MARKERS = ["replacewith", "changeme", "yoursecret", "example", "placeholder"];

/**
 * Returns a human-readable reason the SESSION_SECRET is unusable, or null when it is acceptable. Pure: it
 * reads only its argument and NEVER echoes the secret value into the message (a thrown boot error can land
 * in logs). Rejects a missing / short secret (the pre-existing jwt.ts rule) AND a known placeholder or
 * example value — closing the gap where a 40+-char committed placeholder passed the length check.
 */
export function sessionSecretError(secret: string | undefined | null): string | null {
  if (!secret || secret.length < SESSION_SECRET_MIN_LENGTH) {
    return `SESSION_SECRET is missing or shorter than ${SESSION_SECRET_MIN_LENGTH} characters.`;
  }
  const collapsed = secret.toLowerCase().replace(/[-_\s]/g, "");
  if (PLACEHOLDER_MARKERS.some((marker) => collapsed.includes(marker))) {
    return (
      "SESSION_SECRET is set to a known placeholder/example value. Generate a unique, high-entropy " +
      "secret per environment (e.g. `openssl rand -base64 48`)."
    );
  }
  return null;
}
