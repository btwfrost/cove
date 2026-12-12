# Cove on Fly.io: one image serves the built site, the API and the WebSocket.
FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY scripts/operator-recover.mjs ./scripts/operator-recover.mjs
COPY desktop/builds/latest.yml ./desktop/builds/latest.yml
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8787
CMD ["node", "server/index.mjs"]
