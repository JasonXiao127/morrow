# Morrow app image (plan §2 Backend + §10 deployment).
# Multi-stage, reproducible, non-root. Base images are pinned by digest
# (tag kept alongside for readability; update the digest deliberately,
# e.g. after `docker pull node:22-bookworm-slim` + `docker inspect`).

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS builder

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

RUN corepack enable && corepack prepare pnpm@9.12.3 --activate

# better-sqlite3 needs a compiler when prebuilt binaries are unavailable.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Layer caching: manifests + lockfile first, then frozen install (fatal).
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/agent/package.json packages/agent/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN pnpm install --frozen-lockfile

# Source + reproducible build (failures are fatal; no `|| true`).
COPY . ./
RUN pnpm -r build

# Install ONLY production deps for the server workspace (+ its workspace
# dependencies) from scratch. `pnpm prune --prod` cannot be trusted here:
# with pnpm 9.12.3 at a workspace root it prompts to remove/reinstall each
# subproject's modules directory; in a non-interactive build that prompt
# aborts silently (exit 0) and leaves every devDependency in place, and a
# plain `--prod` install without deleting node_modules first leaves orphan
# dev packages in the shared root `.pnpm` virtual store. A clean filtered
# reinstall from the frozen lockfile is deterministic: the virtual store
# is recreated with prod packages only (apps/web excluded — its dist is
# static). Native prod builds (better-sqlite3) still run in this stage
# because the builder toolchain is present; workspace `@morrow/*` links
# are recreated as relative symlinks into `packages/*/`.
RUN rm -rf node_modules apps/server/node_modules apps/web/node_modules packages/*/node_modules \
  && CI=true pnpm install --prod --frozen-lockfile --filter '@morrow/server...'

# Fail the build rather than ship dev tooling if it ever leaks back in:
# no dev bins in any copied node_modules, no dev packages in `.pnpm`.
RUN set -eu; \
  dev_bleed="$(find node_modules apps/server/node_modules packages/agent/node_modules packages/db/node_modules packages/domain/node_modules packages/shared/node_modules -path '*/.bin/*' \( -name vitest -o -name vite -o -name tsc -o -name tsserver -o -name tsx -o -name tinypool \) -print 2>/dev/null)"; \
  test -z "$dev_bleed"; \
  test -z "$(ls -d node_modules/.pnpm/vitest@* node_modules/.pnpm/vite@* node_modules/.pnpm/typescript@* node_modules/.pnpm/tsx@* node_modules/.pnpm/tinypool@* 2>/dev/null || true)"

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS runner

# Build provenance: deploy scripts pass the clean Git commit as GIT_SHA so an
# image can be traced back to its source. Inspect with:
#   docker image inspect <image> --format '{{index .Config.Labels "org.opencontainers.image.revision"}}'
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.title="Morrow" \
      org.opencontainers.image.revision="${GIT_SHA}"

ENV NODE_ENV=production
# Image defaults must live on the /data volume (mirrors compose.yaml), so a
# bare `docker run -v vol:/data` persists even without compose env overrides.
ENV DATABASE_PATH=/data/morrow.db
ENV BACKUP_DIR=/data/backups
ENV SECRETS_DIR=/data/secrets
ENV ATTACHMENTS_DIR=/data/attachments

RUN useradd -m -u 10001 appuser \
  && mkdir -p /app /data/backups /data/secrets /data/attachments \
  && chown appuser:appuser /app /data /data/backups /data/secrets /data/attachments \
  && chmod 700 /data

WORKDIR /app

# Runtime files only: manifests, built dist, migrations, prompts, PWA assets,
# and pruned production node_modules. Secrets, .env, data/, and test
# artifacts are excluded via .dockerignore and never COPYd here.
COPY --from=builder --chown=appuser:appuser /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=appuser:appuser /app/apps/server/package.json ./apps/server/package.json
COPY --from=builder --chown=appuser:appuser /app/apps/server/dist ./apps/server/dist
COPY --from=builder --chown=appuser:appuser /app/apps/web/dist ./apps/web/dist
COPY --from=builder --chown=appuser:appuser /app/packages/agent/package.json ./packages/agent/package.json
COPY --from=builder --chown=appuser:appuser /app/packages/agent/dist ./packages/agent/dist
COPY --from=builder --chown=appuser:appuser /app/packages/agent/prompts ./packages/agent/prompts
COPY --from=builder --chown=appuser:appuser /app/packages/db/package.json ./packages/db/package.json
COPY --from=builder --chown=appuser:appuser /app/packages/db/dist ./packages/db/dist
COPY --from=builder --chown=appuser:appuser /app/packages/db/migrations ./packages/db/migrations
COPY --from=builder --chown=appuser:appuser /app/packages/domain/package.json ./packages/domain/package.json
COPY --from=builder --chown=appuser:appuser /app/packages/domain/dist ./packages/domain/dist
COPY --from=builder --chown=appuser:appuser /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=appuser:appuser /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=appuser:appuser /app/deploy/backup-cron.sh ./deploy/backup-cron.sh
COPY --from=builder --chown=appuser:appuser /app/node_modules ./node_modules
COPY --from=builder --chown=appuser:appuser /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=builder --chown=appuser:appuser /app/packages/agent/node_modules ./packages/agent/node_modules
COPY --from=builder --chown=appuser:appuser /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=builder --chown=appuser:appuser /app/packages/domain/node_modules ./packages/domain/node_modules
COPY --from=builder --chown=appuser:appuser /app/packages/shared/node_modules ./packages/shared/node_modules

USER appuser

EXPOSE 3000 3001
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "apps/server/dist/index.js"]
