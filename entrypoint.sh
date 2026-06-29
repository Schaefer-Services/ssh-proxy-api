#!/bin/sh
set -e

# Option B: Repo is in image, pull latest changes on container start
# This allows restart-without-rebuild to get the latest code

cd /app

echo "=== SSH Proxy API - Startup ==="
echo "Current commit: $(git rev-parse --short HEAD 2>/dev/null || echo 'unknown')"
echo "Pulling latest changes from origin..."

# Fetch latest changes
if git fetch origin 2>&1; then
    # Get current branch
    BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "main")

    # Check if there are updates
    LOCAL=$(git rev-parse HEAD)
    REMOTE=$(git rev-parse "origin/$BRANCH" 2>/dev/null || echo "$LOCAL")

    if [ "$LOCAL" != "$REMOTE" ]; then
        echo "Updates found! Local: $LOCAL, Remote: $REMOTE"
        echo "Resetting to origin/$BRANCH..."
        git reset --hard "origin/$BRANCH"

        # Re-install dependencies if package.json changed
        if ! git diff --quiet HEAD@{1} HEAD -- package.json 2>/dev/null; then
            echo "package.json changed, re-installing dependencies..."
            npm install --production
        fi

        echo "Now at commit: $(git rev-parse --short HEAD)"
    else
        echo "Already up to date."
    fi
else
    echo "WARNING: git fetch failed, starting with image code"
fi

# Auth mode banner
if [ -n "$SSH_PROXY_API_KEY" ]; then
    echo "=== Auth mode: STANDALONE (local API key enabled, works without Synapse) ==="
else
    echo "=== Auth mode: SYNAPSE-DEPENDENT (set SSH_PROXY_API_KEY to enable standalone mode) ==="
fi

echo "=== Starting SSH Proxy API ==="
exec node server.js
