FROM node:22-slim

# Install git + ca-certificates for entrypoint git pull
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Clone repo at build time (cached layer)
# This is a public repo - no auth needed
RUN git clone https://gitlab.com/schaefer-services/ssh-proxy-api.git . \
    && npm install --production

# Copy entrypoint script
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 12900

# Use entrypoint that pulls latest changes before starting
ENTRYPOINT ["/entrypoint.sh"]
