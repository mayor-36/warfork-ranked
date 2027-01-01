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
COPY apps/worker ./apps/worker
COPY gametypes/warfork_ranked ./gametypes/warfork_ranked
COPY configs ./configs
COPY apps/web/public/maps ./apps/web/public/maps
COPY scripts/build-veto-ui-pak.mjs ./scripts/build-veto-ui-pak.mjs
COPY scripts/package-gametype.mjs ./scripts/package-gametype.mjs

RUN pnpm --filter @warfork-ranked/shared build \
  && pnpm --filter @warfork-ranked/db build \
  && pnpm --filter @warfork-ranked/worker build \
  && node scripts/package-gametype.mjs

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/db/package.json ./packages/db/
COPY apps/web/package.json ./apps/web/
COPY apps/worker/package.json ./apps/worker/
COPY apps/bot/package.json ./apps/bot/
COPY apps/clip-renderer/package.json ./apps/clip-renderer/

RUN pnpm install --frozen-lockfile --prod --filter @warfork-ranked/worker...

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production

COPY docker/worker-entrypoint.sh /usr/local/bin/worker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/worker-entrypoint.sh \
  && chmod +x /usr/local/bin/worker-entrypoint.sh

COPY --chown=node:node --from=prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --chown=node:node --from=prod-deps /app/node_modules ./node_modules
COPY --chown=node:node --from=prod-deps /app/packages/shared/package.json ./packages/shared/package.json
COPY --chown=node:node --from=prod-deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --chown=node:node --from=prod-deps /app/packages/db/package.json ./packages/db/package.json
COPY --chown=node:node --from=prod-deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --chown=node:node --from=prod-deps /app/apps/worker/package.json ./apps/worker/package.json
COPY --chown=node:node --from=prod-deps /app/apps/worker/node_modules ./apps/worker/node_modules

COPY --chown=node:node --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --chown=node:node --from=builder /app/packages/db/dist ./packages/db/dist
COPY --chown=node:node --from=builder /app/packages/db/drizzle ./packages/db/drizzle
COPY --chown=node:node --from=builder /app/apps/worker/dist ./apps/worker/dist
COPY --chown=node:node --from=builder /app/dist/gametype ./dist/gametype
COPY --chown=node:node --from=builder /app/configs ./configs
COPY --chown=node:node --from=builder /app/apps/web/public/maps ./assets/maps

RUN mkdir -p /var/lib/warfork-ranked/uploads \
  && chown -R node:node /var/lib/warfork-ranked

USER node

ENTRYPOINT ["/usr/local/bin/worker-entrypoint.sh"]
CMD ["node", "apps/worker/dist/index.js"]
