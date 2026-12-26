# Osmat Cloud Platform Web 前门（静态产物 + 同源 Remote v3 网关反代，无 Node 运行时，常驻 ~10 MiB）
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

ARG VITE_OSMAT_RELEASE_BASE
ENV VITE_OSMAT_PLATFORM_MODE=gateway

RUN npm run build:packages && npm --workspace @osmat/web run build

FROM nginx:1.29-alpine

ENV NGINX_ENVSUBST_FILTER=^(GATEWAY_|WEB_)
ENV WEB_HOST=0.0.0.0
ENV WEB_PORT=3100
ENV WEB_ROOT=/usr/share/nginx/html
ENV GATEWAY_ORIGIN=http://127.0.0.1:3101
ENV GATEWAY_ACCESS_TOKEN=""

COPY deploy/nginx/osmat-platform-web.conf.template /etc/nginx/templates/default.conf.template
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html
RUN chmod -R a+rX /usr/share/nginx/html

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --quiet --tries=1 --spider "http://127.0.0.1:${WEB_PORT}/manifest.webmanifest" || exit 1
