# Build the dashboard assets. Buildx publishes linux/amd64 and linux/arm64
# images so Docker Desktop works on Windows, Intel Macs and Apple Silicon.
FROM node:22-bookworm-slim AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json .npmrc tsconfig.json vite.config.ts ./
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm ci
COPY src/ ./src/
COPY server/ ./server/
COPY index.html ./
RUN npm run build

# Runtime: one always-on controller process and an on-demand Vault child process.
FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    CONTROL_PORT=6061 \
    VAULT_PORT=6060 \
    DISCOVERY_PORT=41234 \
    GHOST_DATA_DIR=/app/data \
    GHOST_DOCKERIZED=1
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json .npmrc ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY server/ ./server/
COPY bin/ ./bin/
COPY receiver.html receiver.css control.html control.css control.js ./
RUN mkdir -p /app/data && chown -R node:node /app
VOLUME ["/app/data"]
EXPOSE 6060/tcp 6061/tcp 41234/udp
HEALTHCHECK --interval=20s --timeout=4s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:6061/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
USER node
CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "server/supervisor.ts"]
