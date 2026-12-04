# Laboratory image: the real server from this checkout, built once, run as a
# non-root user. Synthetic vaults only; see run.sh.
FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY scripts/make-executable.mjs ./scripts/
RUN npm run build && npm prune --omit=dev --no-audit --no-fund && mkdir -p /app/logs && chown node:node /app/logs
COPY scripts/headless-create-confinement ./scripts/headless-create-confinement
USER node
