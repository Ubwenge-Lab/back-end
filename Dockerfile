# E-Vuze API. Two stages: build (dev deps, compile) and runtime (prod deps only, non-root).
# glibc image (not alpine): @sentry/profiling-node ships a native binary.

FROM node:20-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# prisma generate + nest build
RUN npm run build

FROM node:20-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# prisma (CLI + client) is a production dependency, so migrate deploy works in the image
RUN npm ci --omit=dev
# schema + migrations only; the archived migrations_legacy folder is not needed
COPY --from=build /app/src/prisma/schema.prisma ./src/prisma/schema.prisma
COPY --from=build /app/src/prisma/migrations ./src/prisma/migrations
RUN npx prisma generate
COPY --from=build /app/dist ./dist
# PDFs are written under ./generated-docs (ephemeral until object storage lands)
RUN mkdir -p /app/generated-docs && chown -R node:node /app/generated-docs
USER node
# Render injects PORT; 4000 is the app default
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Apply pending migrations, then start. Safe with a single instance; for several instances
# run `prisma migrate deploy` as a one-off job instead.
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main.js"]
