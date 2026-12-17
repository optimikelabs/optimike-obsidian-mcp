# Laboratory image: the real server from this checkout, built once, run as a
# non-root user. Synthetic vaults only; see run.sh. The build context is the
# repository root, narrowed by Dockerfile.dockerignore next to this file.
# Pinned by digest (multi-platform index of node:24-bookworm-slim); update both together.
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
ENV ORT_DISABLE_TELEMETRY=1
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY scripts/make-executable.mjs ./scripts/
RUN npm run build && npm prune --omit=dev --no-audit --no-fund && mkdir -p /app/logs && chown node:node /app/logs
COPY scripts/headless-create-confinement ./scripts/headless-create-confinement
USER node
