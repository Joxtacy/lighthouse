# lighthouse: stream tools for Archipelago and OBS. No runtime dependencies beyond Bun itself.
FROM oven/bun:1.4.5-alpine

WORKDIR /app
COPY package.json bun.lock ./
COPY src ./src
COPY public ./public

# The SQLite database lives in /data; mount a volume there.
RUN mkdir -p /data && chown bun:bun /data
ENV NODE_ENV=production \
    PORT=8080 \
    DB_PATH=/data/lighthouse.db

USER bun
EXPOSE 8080
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

# bun is PID 1 and handles SIGTERM itself (closes connections and the database).
CMD ["bun", "run", "src/main.ts"]
