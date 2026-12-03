# ---- Base Node ----
# Pinned to an exact Node.js release supported by the project. Shadow parity
# needs Node 24.10 or later (SQLite authorizer) and compares the ICU and tz
# database versions with the live host, so keep both sides on the same release.
FROM node:24.17.0-alpine3.24 AS base
WORKDIR /usr/src/app
ENV NODE_ENV=production

# ---- Dependencies ----
# Install dependencies first to leverage Docker cache
FROM base AS deps
WORKDIR /usr/src/app
COPY package.json package-lock.json* ./
# Use npm ci for deterministic installs based on lock file
# Install only production dependencies in this stage for the final image
RUN npm ci --only=production

# ---- Builder ----
# Build the application
FROM base AS builder
WORKDIR /usr/src/app
# Copy dependency manifests and install *all* dependencies (including dev)
COPY package.json package-lock.json* ./
RUN npm ci
# Copy the rest of the source code
COPY . .
# Build the TypeScript project
RUN npm run build

# ---- Runner ----
# Final stage with only production dependencies and built code
FROM base AS runner
WORKDIR /usr/src/app
# Copy production node_modules from the 'deps' stage
COPY --from=deps /usr/src/app/node_modules ./node_modules
# Copy built application from the 'builder' stage
COPY --from=builder /usr/src/app/dist ./dist
# Copy package.json (needed for potential runtime info, like version)
COPY package.json .
COPY profiles/guarded-read-target.env ./profiles/guarded-read-target.env
COPY scripts/qualify-shadow-parity.mjs ./scripts/qualify-shadow-parity.mjs

# The serving identity reports the commit the image was built from:
#   docker build --build-arg MCP_BUILD_COMMIT=$(git rev-parse HEAD) .
ARG MCP_BUILD_COMMIT=""
ENV MCP_BUILD_COMMIT=$MCP_BUILD_COMMIT
# Time zone names for TZ; the identity check still compares effective offsets.
RUN apk add --no-cache tzdata

# Create a non-root user and switch to it
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
USER appuser

# Expose port if the application runs a server (adjust if needed)
# EXPOSE 3000

# Command to run the application
CMD ["node", "dist/index.js"]
