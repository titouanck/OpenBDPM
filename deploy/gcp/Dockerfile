# Build multi-stage reproductible pour le job privé OpenBDPM (Google Cloud Run Jobs)
FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.sync.json ./
RUN npm ci --legacy-peer-deps

COPY src/shared ./src/shared
COPY src/sync ./src/sync
RUN npm run build && npm prune --omit=dev --legacy-peer-deps

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=256"

# Utilisateur non-root dédié
RUN addgroup -S openbdpm && adduser -S openbdpm -G openbdpm

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

USER openbdpm
ENTRYPOINT ["node", "dist/sync/cli.js"]
CMD ["sync"]
