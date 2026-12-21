FROM node:26-alpine

LABEL org.opencontainers.image.source="https://github.com/gaplist/gaplist" \
      org.opencontainers.image.description="Find music that's on streaming services and still missing from music trackers." \
      org.opencontainers.image.licenses="Apache-2.0"

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3847 \
    GAPLIST_CONFIG=/config/config.json \
    GAPLIST_DATA=/data \
    PUID=1000 \
    PGID=1000

RUN apk add --no-cache su-exec tzdata

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY webui ./webui
COPY config.example.json ./
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh

RUN mkdir -p /config /data \
    && chown -R node:node /app /config /data \
    && chmod 755 /usr/local/bin/entrypoint.sh

EXPOSE 3847

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3847/healthz || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "src/gaplist/server.js"]
