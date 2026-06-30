FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY server.js ./
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Create data directory for SSH targets (ssh_targets.json)
RUN mkdir -p /app/data

# Expose port (container listens on 12900 by default)
EXPOSE 12900

# Optional environment variables:
#   SSH_PROXY_API_KEY   - if set, enables standalone auth mode (no Synapse needed)
#   PORT                - listen port (default 12900)
#   SSH_TARGETS_FILE    - path to targets JSON (default /app/data/ssh_targets.json)
#   SYNAPSE_AUTH_URL    - Synapse verification URL (default https://synapse.schaefer.zone/memory/stats)
#   LOG_LEVEL           - fastify log level (default info)

# Docker healthcheck — uses the unauthenticated /health endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:12900/health || exit 1

ENTRYPOINT ["/entrypoint.sh"]
