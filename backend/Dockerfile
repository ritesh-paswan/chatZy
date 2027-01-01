# Production backend container for chatZy API (build context: ./backend)
# Node 22 LTS (Jod) exceeds backend/package.json engines (>=20) with small Alpine footprint.
FROM node:22-alpine

# Install tini for POSIX PID 1 signal forwarding/reaping and ca-certificates for strict TLSv1.2+ to TiDB/Resend.
RUN apk add --no-cache tini ca-certificates

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DEV_PRINT_OTP=false \
    CHATZY_DISABLE_DOTENV=1

# Install production runtime dependencies strictly matching package-lock.json without lifecycle scripts.
COPY --chown=root:node package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Copy runtime application modules only; remove staging CLI migrator helpers not imported by src/server.js.
COPY --chown=root:node src ./src
RUN rm -f /app/src/staging-migrator.js /app/src/staging-migration-env.js /app/src/staging-migration-sql.js \
    && chmod -R u=rwX,go=rX /app \
    && test -r /app/src/server.js \
    && test ! -e /app/src/staging-migrator.js \
    && test ! -e /app/src/staging-migration-env.js \
    && test ! -e /app/src/staging-migration-sql.js \
    && test -z "$(find /app/src -maxdepth 4 \( -name '*.cfg' -o -name '*.pem' -o -name '*.key' -o -name '*.p12' -o -name '*.pfx' -o -name '*.sql' \))"

EXPOSE 8080

# Bounded zero-DB readiness probe targeting /api/ready (200 READY/DISABLED vs 503 STARTING/RECOVERING/DRAINING).
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/ready', { signal: AbortSignal.timeout(4000) }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# Run strictly unprivileged.
USER node

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/server.js"]
