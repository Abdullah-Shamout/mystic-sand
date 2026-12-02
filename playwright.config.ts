import { defineConfig } from "@playwright/test";

// End-to-end tests run against the production server: `npm run build`, then `next start`.
// Uses the locally installed Google Chrome, so no browser download is needed.
//
// The storefront now reads catalog / settings / home from Postgres at request time, so the run
// needs a database: globalSetup migrates + seeds it, and DATABASE_URL must be set in the
// environment (CI service container or the local dev DB). `next start` inherits that DATABASE_URL.
export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  // Serial: the whole suite shares ONE `next start` + Postgres. admin.spec mutates the settings
  // singleton (e.g. the delivery fee → 1500, held live across a ~20s reload-until-pass loop, plus
  // whatsapp/phone) and updateTag purges the cache process-wide, while e2e.spec asserts the DEFAULT
  // fee / delivery / footer with no tolerance — under parallel workers that is a cross-file flake, not
  // a product bug. workers:1 keeps the single shared `next start` + one DB serialized; true per-worker
  // DB isolation (a DB + webServer per worker) would restore parallelism but is deferred, not this phase.
  workers: 1,
  reporter: [["list"]],
  // Migrate + seed the test DB before the run (requires DATABASE_URL).
  globalSetup: "./tests/global-setup.ts",
  use: {
    baseURL: "http://localhost:4319",
    channel: "chrome",
    trace: "retain-on-failure",
  },
  webServer: {
    // `next start` serves the `.next` production build, so `npm run build` must run first
    // (there is no `out/` anymore). reuseExistingServer lets a server started by hand be reused.
    command: "npx next start -p 4319",
    // Readiness probe: "/" is a DB-free locale redirect (proxy.ts). Playwright starts the webServer
    // BEFORE globalSetup, so the probe must not depend on a migrated DB — every /[locale] route does.
    url: "http://localhost:4319/",
    reuseExistingServer: true,
    timeout: 120_000,
    // DATABASE_URL is inherited from the Playwright process env; APP_ENV marks the sandbox-safe env.
    // PAYMENT_PROVIDER + PAYMENT_SANDBOX_OK let `next start` boot under the instrumentation payment
    // assertion (src/instrumentation.ts): sandbox only boots in a sandbox-safe env with the opt-in.
    // Uploaded test images go to a throwaway dir under test-results (gitignored), not the repo root.
    env: {
      APP_ENV: "test",
      PAYMENT_PROVIDER: "sandbox",
      PAYMENT_SANDBOX_OK: "true",
      // Tests must NEVER send real email. Pin the notifier to the log adapter so a developer whose
      // local `.env` sets NOTIFIER=resend (with a live RESEND_API_KEY) does not fire real order emails
      // — and burn the Resend quota — on every sandbox-purchase spec. `next start` would otherwise read
      // NOTIFIER from `.env` since this env block doesn't set it. CI sets no RESEND_* vars, so it already
      // falls back to log; this makes the guarantee explicit and local-safe.
      NOTIFIER: "log",
      // Lets the /api/payments/sandbox/webhook path authenticate signed test webhooks (the sandbox
      // gateway's parseWebhook rejects when no secret is configured).
      SANDBOX_WEBHOOK_SECRET: "test-sandbox-webhook-secret",
      // Lets reconcile.spec POST the /api/orders/reconcile route (it 404s without a configured secret).
      RECONCILE_SECRET: "test-reconcile-secret",
      // The whole serial suite drives many checkouts through ONE `next start` from a single localhost IP
      // (no XFF), so they all share one bucket in the process-global checkout limiter. Raise its cap far
      // above the suite's total so purchase specs never trip it; the prod default (15/IP/15min) is proven
      // by the unit test (src/server/orders/checkout-rate-limit.test.ts), not the e2e.
      CHECKOUT_RATE_LIMIT_MAX: "100000",
      UPLOADS_DIR: "test-results/uploads",
    },
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    { name: "mobile", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
});
