# Optional build accelerators: --build-arg NPM_REGISTRY=https://registry.npmmirror.com
# (--cn-mirror in deploy.sh) and --build-arg APT_MIRROR=<deb mirror host> for apt.
ARG NPM_REGISTRY=
ARG APT_MIRROR=

FROM node:24.19.0-bookworm-slim AS build
ARG NPM_REGISTRY
WORKDIR /app
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Frontend bundle: the server serves web/dist (WEB_STATIC_DIR default), so the image must
# carry it or a fresh `docker compose up` shows no Web UI at all.
FROM node:24.19.0-bookworm-slim AS web-build
ARG NPM_REGISTRY
WORKDIR /app
COPY web/package.json web/package-lock.json ./web/
WORKDIR /app/web
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi \
    && npm ci
COPY web ./
RUN npm run build

FROM node:24.19.0-bookworm-slim
ARG APT_MIRROR
LABEL org.opencontainers.image.title="Aster"
WORKDIR /app
ENV NODE_ENV=production \
    NODE_USE_ENV_PROXY=1 \
    DATA_DIR=/data \
    HOME=/data \
    NPM_CONFIG_CACHE=/data/.npm
# Agent tools and operator commands use Bash; core memory is a directory under /data.
RUN if [ -n "$APT_MIRROR" ]; then \
      sed -i "s|deb.debian.org|$APT_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
    && apt-get update && apt-get install -y --no-install-recommends bash ca-certificates git openssh-client util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data /net-config && chown node:node /data /net-config
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=web-build --chown=node:node /app/web/dist ./web/dist
USER node
VOLUME ["/data"]
CMD ["flock", "--no-fork", "--nonblock", "/data/app.lock", "node", "dist/src/main.js"]
