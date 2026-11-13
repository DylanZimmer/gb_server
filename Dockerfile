# The gb-server API container. The source importers have their own image (python/Dockerfile).
FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

# Imports run in the separate ingest container; this server only links concepts and builds packs.
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data INGEST_MODE=external

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000

CMD ["node", "bin/www"]
