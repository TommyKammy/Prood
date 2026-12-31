# syntax=docker/dockerfile:1.7

FROM node:26.13.0-bookworm-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install --global --no-audit --no-fund pnpm@10.34.9

FROM base AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY .pnpmfile.cjs LICENSE package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
RUN pnpm install --frozen-lockfile
RUN pnpm build
COPY scripts/package-runtime.mjs scripts/check-runtime.mjs ./scripts/
# Normalize private checkout modes only on the packaged files read by USER node.
RUN --network=none node scripts/package-runtime.mjs /runtime \
    && node scripts/check-runtime.mjs /runtime \
    && chmod -R a+rX,go-w /runtime

FROM node:26.13.0-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Install PostgreSQL client matching the target server major version (16 or 18).
# Pass `--build-arg PG_CLIENT_MAJOR=18` (handled automatically by deploy/postgres/docker-compose.yml
# from PG_VERSION) when deploying against PostgreSQL 18 so pg_dump/pg_restore match the server major.
ARG PG_CLIENT_MAJOR=16
ENV PATH="/usr/lib/postgresql/${PG_CLIENT_MAJOR}/bin:$PATH"
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
  && install -d -m 0755 /usr/share/keyrings \
  && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
     | gpg --dearmor -o /usr/share/keyrings/postgresql.gpg \
  && echo "deb [signed-by=/usr/share/keyrings/postgresql.gpg] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
     > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends "postgresql-client-${PG_CLIENT_MAJOR}" \
  && apt-get purge -y --auto-remove curl gnupg \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /runtime/ ./

# Pre-create writable mount points owned by `node` so fresh named Docker volumes
# mounted at /data (SQLite DB), /data/attachments (local attachment store), and
# /backups inherit node:node 0700 ownership.
RUN mkdir -p /data /data/attachments /backups \
  && chown -R node:node /data /backups \
  && chmod 0700 /data /data/attachments /backups

ENV PROOD_RECOVERY_DIR=/backups/recovery
USER node
RUN --network=none node --input-type=module -e "await import('./apps/server/dist/index.js'); await import('./apps/worker/dist/index.js')"
EXPOSE 3000
CMD ["node", "apps/server/dist/index.js"]
