FROM node:22-alpine

WORKDIR /app

# Install production dependencies only
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

# Copy authoritative server modules
COPY server.js store.js league.js match-manager.js ./

# Persistent data directory for accounts, clubs, career profiles & leagues
ENV NODE_ENV=production
ENV PORT=8787
ENV DATA_DIR=/data
ENV TRUST_PROXY=1
ENV ROOM_MODE=0

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/health || exit 1

CMD ["node", "server.js"]
