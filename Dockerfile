# Cove in one image: the built site, the API and the WebSocket.
# Build: docker build -t cove .
# Run:   docker run --env-file .env -p 8787:8787 cove
# The full self-hosting guide is docs/SELF_HOSTING.md.
FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim
LABEL org.opencontainers.image.title="Cove"
LABEL org.opencontainers.image.description="Open source chat and peer-to-peer voice for small groups"
LABEL org.opencontainers.image.source="https://github.com/btwfrost/cove"
LABEL org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production
ENV COVE_PORT=8787
ENV HOST=0.0.0.0
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY version.json ./version.json
COPY server ./server
COPY shared ./shared
COPY scripts/operator-recover.mjs ./scripts/operator-recover.mjs
COPY scripts/create-operator.mjs ./scripts/create-operator.mjs
COPY scripts/backup.mjs ./scripts/backup.mjs
COPY scripts/backup-rotate.mjs ./scripts/backup-rotate.mjs
COPY scripts/tables.mjs ./scripts/tables.mjs
COPY scripts/seed.mjs ./scripts/seed.mjs
COPY scripts/seed-official.mjs ./scripts/seed-official.mjs
COPY desktop/builds/latest.yml ./desktop/builds/latest.yml
COPY --from=build /app/dist ./dist
RUN mkdir -p /app/backups && chown node:node /app/backups
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server/index.mjs"]
