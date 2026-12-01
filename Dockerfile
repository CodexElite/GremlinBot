# syntax=docker/dockerfile:1
# Saber Lounge Bot — multi-stage Docker build (Spec §10, Addendum R2 §A8).
# Build stage compiles TypeScript and builds the native better-sqlite3 module;
# runtime stage is slim, non-root, and carries only production deps + dist.
# No provider-specific services, metadata APIs, or file paths.

FROM node:24-alpine AS build
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine AS runtime
# util-linux provides the `flock` command the OS publisher lock requires
# (P0-R17, kernel-held exclusive lock on a stable inode). BusyBox flock
# is not relied on.
RUN apk add --no-cache tini util-linux
WORKDIR /app
RUN addgroup -S bot && adduser -S bot -G bot \
  && mkdir -p /app/data /backups \
  && chown -R bot:bot /app /backups
COPY --from=build --chown=bot:bot /app/package.json /app/package-lock.json ./
COPY --from=build --chown=bot:bot /app/node_modules ./node_modules
COPY --from=build --chown=bot:bot /app/dist ./dist
USER bot
ENV NODE_ENV=production
# Measurable healthcheck (R2-008): local file check only — no network call,
# no live Discord/Twitch API call. Fails if the signal is >30s stale, the DB
# check failed, or the lock is not owned. A lock-losing container must not
# report healthy as a publisher.
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=40s \
  CMD ["node", "dist/scripts/healthcheck.js"]
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
