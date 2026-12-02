# syntax=docker/dockerfile:1

# ─────────────────────────────────────────────────────────────────────────────
# Mystic Sand — production image (Phase 9, self-hosting).
#
# Guides consulted (resolved from web/): node_modules/next/dist/docs/01-app/
# 03-api-reference/05-config/01-next-config-js/output.md (standalone mechanism)
# and .../02-guides/self-hosting.md. `output: "standalone"` (next.config.ts) makes
# `next build` trace each route's files — including select node_modules — into
# `.next/standalone`, with a minimal `server.js`; the runtime image then needs no
# `npm install`. `public/` and `.next/static` are NOT copied by standalone, so we
# copy them in (per output.md's "copy manually" note).
#
# Built ON linux/amd64 and run there (Ubuntu 26.04 VPS). The Windows dev
# node_modules are NEVER copied in — `npm ci` runs inside the image so the native
# modules (sharp, @node-rs/argon2) resolve their linux-x64 GLIBC binaries. The
# base is Debian "bookworm" slim on purpose: sharp's prebuilt libvips and
# @node-rs/argon2's prebuilt binary are the *-gnu (glibc) variants, NOT musl — an
# Alpine (musl) base would fail to load them at runtime. Node is pinned to 22 to
# match .github/workflows (CI) and the project's local Node; Next 16 needs >= 20.9.
#
# Targets:
#   • runner  — the Next standalone server (the `app` compose service).
#   • migrate — tsx + scripts + drizzle, for the one-shot `migrate` compose service.
# Build both for the server with:
#   docker buildx build --platform linux/amd64 --target runner  -t mystic-sand-app:latest     --load .
#   docker buildx build --platform linux/amd64 --target migrate -t mystic-sand-migrate:latest --load .
# ─────────────────────────────────────────────────────────────────────────────

ARG NODE_VERSION=22

# ---- base ---------------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# ---- deps ---------------------------------------------------------------------
# Full install (incl. devDeps: `next build`, tsx and drizzle-kit need them).
# Layer-cached on the lockfile. `npm ci` installs the linux-x64 optional natives
# recorded in the committed package-lock.json (verified present: @next/swc-linux-
# x64-gnu, @img/sharp-linux-x64, @img/sharp-libvips-linux-x64, @node-rs/argon2-
# linux-x64-gnu, @tailwindcss/oxide-linux-x64-gnu, lightningcss-linux-x64-gnu,
# @esbuild/linux-x64).
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

# ---- build --------------------------------------------------------------------
# Produces `.next/standalone`. The build is DB-free and secret-free: getDb() is
# lazy (src/server/db/index.ts) and the instrumentation boot guard is skipped
# during PHASE_PRODUCTION_BUILD (src/instrumentation.ts). Only NEXT_PUBLIC_* are
# read here, because `next build` INLINES them into the client bundle — pass them
# as build args when the real values are known (empty is fine pre-domain).
FROM base AS build
ARG NEXT_PUBLIC_SITE_URL=
ARG NEXT_PUBLIC_BASE_PATH=
ENV NEXT_PUBLIC_SITE_URL=${NEXT_PUBLIC_SITE_URL}
ENV NEXT_PUBLIC_BASE_PATH=${NEXT_PUBLIC_BASE_PATH}
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# ---- migrate ------------------------------------------------------------------
# One-shot DB tooling image: `tsx scripts/migrate.ts` / `scripts/seed.ts`. Keeps
# the FULL node_modules (tsx, drizzle-orm, pg, @node-rs/argon2, dotenv) plus the
# sources the scripts import. tsx resolves the "@/…" path alias from tsconfig.json,
# so that file MUST be present; migrate.ts reads SQL from ./drizzle; seed.ts
# imports the canonical catalog from ./src/data. (Verified with esbuild: seed.ts +
# migrate.ts resolve local inputs only under src/ and scripts/.) The standalone
# runner happens to carry src/scripts/drizzle too (see the over-trace note in the
# runner stage), but it has NO tsx/drizzle-kit to run them and server.js never
# imports them — so migrations/seed remain unreachable at request time.
FROM base AS migrate
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig.json drizzle.config.ts ./
COPY drizzle ./drizzle
COPY scripts ./scripts
COPY src ./src
USER node
# Default: apply migrations only (idempotent/additive). Seeding is a SEPARATE,
# explicit step — `docker compose run --rm migrate npm run db:seed` — because the
# seed RESETS stock/prices/copy to the src/data values on every run (see the
# header of scripts/seed.ts), so it must NOT run on every redeploy.
CMD ["npm", "run", "db:migrate"]

# ---- runner -------------------------------------------------------------------
# Minimal production runtime: the standalone server + static assets only.
FROM base AS runner
ENV NODE_ENV=production
# server.js honours PORT/HOSTNAME; bind all interfaces so Caddy reaches it on the
# internal compose network. The port is NOT published to the host (see compose).
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

# Standalone bundle (server.js + traced node_modules), then the two folders
# standalone does not copy itself. Owned by `node` so the non-root server can
# write its runtime cache (.next/cache). NOTE: a dynamic fs.readFile in app code
# (src/server/storage/local.ts) makes Turbopack trace the WHOLE project into
# standalone — so this bundle also carries src/, scripts/, drizzle/ and (on a dev
# machine) .env. In THIS image that is harmless: `.dockerignore` keeps .env out of
# the build context entirely (it is the sole safeguard against baking the secret
# in), and the extra source only inflates image size — it is never executed.
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public

# Native-module insurance. sharp is in serverExternalPackages (loaded from
# node_modules at runtime), and @node-rs/argon2 picks its binary via a platform-
# conditional require — both are shapes NFT tracing can miss. Overlay the FULL
# linux-x64 trees from the build stage so the glibc .node binaries + libvips are
# guaranteed present. (Redundant when tracing already copied them; harmless.)
COPY --from=build /app/node_modules/sharp ./node_modules/sharp
COPY --from=build /app/node_modules/@img ./node_modules/@img
COPY --from=build /app/node_modules/@node-rs ./node_modules/@node-rs
COPY --from=build /app/node_modules/detect-libc ./node_modules/detect-libc
COPY --from=build /app/node_modules/semver ./node_modules/semver

# Uploaded images live on a mounted named volume (see compose). Create the dir
# owned by `node` so the fresh volume inherits that ownership and the non-root
# server can write to it. Must match UPLOADS_DIR in .env (/app/uploads).
RUN mkdir -p /app/uploads && chown -R node:node /app/uploads

USER node
EXPOSE 3000
CMD ["node", "server.js"]
