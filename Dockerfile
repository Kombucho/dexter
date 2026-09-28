# Dexter on an always-on Fly Machine. Sprites were tested first (28 Sep 2026) and sleep when idle even with a
# service holding a websocket open, which a bot guarding LP positions can't afford.
# PAPER MODE by default: no wallet key is baked in; secrets come from `fly secrets`, state lives on the volume.
FROM node:22-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --loglevel=error && npm i -g gmgn-cli@1.5.2 --loglevel=error
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
# data/ is the Fly volume (paper/live state, logs, blacklist, post-mortems).
ENV NODE_ENV=production
ENTRYPOINT ["tini", "--"]
CMD ["node", "scripts/supervise.mjs"]
