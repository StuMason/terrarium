FROM node:22-bookworm-slim

# Chromium renders the pictures agents ask for with /api/view
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public

# the world lives in one SQLite file; mount a volume here
RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production PORT=4470 TERRARIUM_DB=/data/terrarium.db CHROMIUM_PATH=/usr/bin/chromium NODE_NO_WARNINGS=1
USER node
EXPOSE 4470
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD curl -fsS http://127.0.0.1:4470/health || exit 1
# node directly, so SIGTERM reaches it and queued work is saved before exit
CMD ["node", "server/index.js"]
