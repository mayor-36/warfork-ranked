# syntax=docker/dockerfile:1

FROM node:22-alpine AS base
WORKDIR /app
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@12 --activate

FROM base AS builder
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/db/package.json ./packages/db/
COPY apps/web/package.json ./apps/web/
COPY apps/worker/package.json ./apps/worker/
COPY apps/bot/package.json ./apps/bot/
COPY apps/clip-renderer/package.json ./apps/clip-renderer/

RUN pnpm install --frozen-lockfile

COPY packages/shared ./packages/shared
COPY packages/db ./packages/db
COPY apps/web ./apps/web
COPY gametypes/warfork_ranked ./gametypes/warfork_ranked
COPY configs ./configs
COPY sidecar ./sidecar
COPY scripts/build-veto-ui-pak.mjs ./scripts/build-veto-ui-pak.mjs
COPY scripts/package-community-kit.mjs ./scripts/package-community-kit.mjs

ARG PUBLIC_SITE_DOMAIN=warforkranked.com
ARG PUBLIC_SITE_URL=https://warforkranked.com
ENV PUBLIC_SITE_DOMAIN=$PUBLIC_SITE_DOMAIN
ENV PUBLIC_SITE_URL=$PUBLIC_SITE_URL

RUN pnpm --filter @warfork-ranked/shared build \
  && pnpm --filter @warfork-ranked/db build \
  && pnpm --filter @warfork-ranked/web build \
  && node scripts/package-community-kit.mjs

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/db/package.json ./packages/db/
COPY apps/web/package.json ./apps/web/
COPY apps/worker/package.json ./apps/worker/
COPY apps/bot/package.json ./apps/bot/
COPY apps/clip-renderer/package.json ./apps/clip-renderer/

RUN pnpm install --frozen-lockfile --prod --filter @warfork-ranked/web...

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4321

COPY --chown=node:node --from=prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --chown=node:node --from=prod-deps /app/node_modules ./node_modules
COPY --chown=node:node --from=prod-deps /app/packages/shared/package.json ./packages/shared/package.json
COPY --chown=node:node --from=prod-deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --chown=node:node --from=prod-deps /app/packages/db/package.json ./packages/db/package.json
COPY --chown=node:node --from=prod-deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --chown=node:node --from=prod-deps /app/apps/web/package.json ./apps/web/package.json
COPY --chown=node:node --from=prod-deps /app/apps/web/node_modules ./apps/web/node_modules

COPY --chown=node:node --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --chown=node:node --from=builder /app/packages/db/dist ./packages/db/dist
COPY --chown=node:node --from=builder /app/apps/web/dist ./apps/web/dist
COPY --chown=node:node --from=builder /app/dist/community-kit ./dist/community-kit

RUN mkdir -p /var/lib/warfork-ranked/uploads \
  && chown -R node:node /var/lib/warfork-ranked

USER node
EXPOSE 4321

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4321/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/web/dist/server/entry.mjs"]
