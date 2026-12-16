# carelink-bridge — multi-stage build, small runtime image (issue #61).
#
# The runtime stage installs production dependencies only, so `tsx` is absent and
# `npm run doctor` / `npm run login` (which invoke it) DO NOT WORK IN THIS IMAGE —
# verified: `sh: 1: tsx: not found`. Use the compiled entrypoints instead:
#
#   docker build -t carelink-bridge .
#   docker run -d --name carelink-bridge --env-file .env \
#     -e CARELINK_LOGINDATA_FILE=/data/logindata.json -v carelink-data:/data \
#     carelink-bridge
#   docker cp logindata.json carelink-bridge:/data/logindata.json
#   docker restart carelink-bridge
#
# ⚠ Do NOT bind-mount logindata.json, with or without :ro. Token refresh writes
# a temp file and renames it over the destination, and rename onto a bind-mounted
# FILE fails with EBUSY either way — after which every fetch fails with a bare
# errno and the container never re-logins. Measured, not theorised. Mounting a
# DIRECTORY and pointing CARELINK_LOGINDATA_FILE into it (#341) is what keeps the
# token across rebuilds: the rename target is then a real inode in the volume.
# `docker cp` into that volume is the write path that works; `docker exec
# carelink-bridge npm run doctor:dist` is the pre-flight (the compiled form).
#
# A login can also be completed with no TTY at all by setting
# CARELINK_LOGIN_CALLBACK_URL to the redirect URL — and with no token, no TTY and
# no callback URL, `dist/main.js` exits 78 with a message naming the missing
# login rather than waiting at a readline prompt forever (#341).
#
# The image enables the loopback-only observability server by default
# (CARELINK_METRICS_PORT=8081) so the HEALTHCHECK can probe /healthz.
# The server binds 127.0.0.1 — the container's own loopback — so no port
# needs publishing for the healthcheck to work.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim

# OCI provenance labels. Without these a published image is anonymous: no way
# to tell which repository, commit or version built it. docker/metadata-action
# supplies the values at build time; declaring them here means the labels
# survive a plain `docker build` too, and keeps `docker inspect` useful.
LABEL org.opencontainers.image.title="carelink-bridge" \
      org.opencontainers.image.description="Bridge Medtronic CareLink pump and CGM data to Nightscout" \
      org.opencontainers.image.source="https://github.com/NovaLux12/carelink-bridge" \
      org.opencontainers.image.url="https://github.com/NovaLux12/carelink-bridge" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.vendor="Nova Lux"

WORKDIR /app
ENV NODE_ENV=production
# Default ON so the container-level HEALTHCHECK has something to probe.
# Override with `--env CARELINK_METRICS_PORT=0` to run headless.
ENV CARELINK_METRICS_PORT=8081
COPY package.json package-lock.json ./
# ⚠ --omit=optional IS DELIBERATE, AND IT IS SAFE BECAUSE OF THE LAZY IMPORT.
#
# `puppeteer-core` is an optionalDependency (8.7 MB of a 38 MB production
# install, and most of the dependency tree) used by exactly one of three login
# strategies. This image ships no Chrome, so that strategy can never run here —
# paying for it in every layer would be pure waste. Measured: 38 MB / 58 packages
# with it, 5.1 MB / 35 without.
#
# This only works because src/login.ts loads it with `await import(...)` inside a
# try/catch instead of a static import. With a static import the module would
# fail to LOAD and `doctor`/`login`/the daemon would all be broken in this image.
# Verified by hiding node_modules/puppeteer-core and importing the built module.
#
# Login in a container therefore uses strategy 3 — paste the redirect URL into
# `docker run -it`, or set CARELINK_LOGIN_CALLBACK_URL so no prompt is needed at
# all — which is the documented path for headless installs (#341).
RUN npm ci --omit=dev --omit=optional && npm cache clean --force
COPY --from=build --chown=node:node /app/dist ./dist
# /app must be writable for state.json (USER node below).
RUN chown node:node /app
USER node
EXPOSE 8081
# Graceful stop: src/shutdown.ts allows DEFAULT_BACKSTOP_MS (60s) for an
# in-flight poll / 30s Nightscout POST and a tracked STALE webhook. Docker's
# default stop grace is only 10s and has no Dockerfile-level setting, so run
# with `--stop-timeout 90` or `stop_grace_period: 90s` in compose; otherwise
# SIGKILL truncates the very upload the drain exists to finish (#317).
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "const raw=process.env.CARELINK_METRICS_PORT;const p=(raw==null||raw==='')?'8081':raw;if(p==='0')process.exit(0);fetch('http://127.0.0.1:'+p+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
