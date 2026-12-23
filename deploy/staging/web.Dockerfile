# syntax=docker/dockerfile:1

# Builder: compiles the API-only web bundle (no demo code) with Bun.
FROM oven/bun:1.5.0 AS builder
WORKDIR /src

COPY apps/web/package.json apps/web/bun.lock ./apps/web/
COPY apps/web/patches ./apps/web/patches
RUN cd apps/web && bun install --frozen-lockfile

COPY docs/REQUIREMENTS.md docs/ARCHITECTURE.md ./docs/
COPY apps/web ./apps/web

ENV VITE_API_MODE=api \
    VITE_HYBRID_DEMO=false \
    VITE_API_BASE_URL= \
    VITE_WS_BASE_URL=

# Build script invokes `node scripts/sync-docs.mjs`; `--bun` runs it on Bun without Node.
RUN cd apps/web && bun --bun run build

# Runtime: non-root Caddy serving the static SPA behind the edge proxy in staging.
FROM caddy:2.11.9-alpine AS runtime

# Keep Caddy's state out of the upstream VOLUME /data and /config so the non-root user owns it.
ENV XDG_DATA_HOME=/var/lib/caddy/data \
    XDG_CONFIG_HOME=/var/lib/caddy/config

RUN addgroup -S -g 10001 caddy \
    && adduser -S -u 10001 -G caddy -H -s /sbin/nologin caddy \
    && mkdir -p /var/lib/caddy/data /var/lib/caddy/config \
    && chown -R 10001:10001 /var/lib/caddy

COPY --from=builder /src/apps/web/dist /srv
COPY deploy/staging/web.Caddyfile /etc/caddy/Caddyfile

USER 10001:10001
EXPOSE 8080
