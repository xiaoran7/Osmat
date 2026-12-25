FROM node:22-bookworm-slim AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/harness/package.json packages/harness/package.json
COPY packages/mobile-bridge/package.json packages/mobile-bridge/package.json
COPY packages/plugins/package.json packages/plugins/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/desktop-win/package.json apps/desktop-win/package.json
COPY apps/android-edge/package.json apps/android-edge/package.json
COPY vendor/agenthub/packages/remote-core/package.json vendor/agenthub/packages/remote-core/package.json

RUN npm ci

COPY vendor/agenthub/packages/remote-core vendor/agenthub/packages/remote-core
COPY packages packages
COPY apps/web apps/web
COPY apps/server apps/server

ARG VITE_OSMAT_RELEASE_BASE
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends tini git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /opt/data /opt/workspace /app/apps/web /app/apps/server \
    /app/packages/protocol /app/packages/harness /app/packages/mobile-bridge /app/packages/plugins \
 && chown -R node:node /app /opt/data /opt/workspace

COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/vendor/agenthub/packages/remote-core/package.json ./vendor/agenthub/packages/remote-core/package.json
COPY --from=builder --chown=node:node /app/vendor/agenthub/packages/remote-core/dist ./vendor/agenthub/packages/remote-core/dist
COPY --from=builder --chown=node:node /app/packages/protocol/package.json ./packages/protocol/package.json
COPY --from=builder --chown=node:node /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder --chown=node:node /app/packages/harness/package.json ./packages/harness/package.json
COPY --from=builder --chown=node:node /app/packages/harness/dist ./packages/harness/dist
COPY --from=builder --chown=node:node /app/packages/mobile-bridge/package.json ./packages/mobile-bridge/package.json
COPY --from=builder --chown=node:node /app/packages/mobile-bridge/dist ./packages/mobile-bridge/dist
COPY --from=builder --chown=node:node /app/packages/plugins/package.json ./packages/plugins/package.json
COPY --from=builder --chown=node:node /app/packages/plugins/dist ./packages/plugins/dist
COPY --from=builder --chown=node:node /app/apps/web/package.json ./apps/web/package.json
COPY --from=builder --chown=node:node /app/apps/web/dist ./apps/web/dist
COPY --from=builder --chown=node:node /app/apps/server/package.json ./apps/server/package.json
COPY --from=builder --chown=node:node /app/apps/server/dist ./apps/server/dist

ENV NODE_ENV=production \
    NO_PROXY=localhost,127.0.0.1,::1 \
    HOST=0.0.0.0 \
    PORT=4390 \
    OSMAT_REQUIRE_AUTH=1 \
    OSMAT_DATA_DIR=/opt/data \
    OSMAT_WORKSPACE_DIR=/opt/workspace

USER node

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '4390') + '/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--use-env-proxy", "--network-family-autoselection-attempt-timeout=500", "apps/server/dist/index.js"]
