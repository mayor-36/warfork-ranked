# syntax=docker/dockerfile:1

FROM node:22-slim AS base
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
COPY apps/bot ./apps/bot

RUN pnpm --filter @warfork-ranked/shared build \
  && pnpm --filter @warfork-ranked/db build \
  && pnpm --filter @warfork-ranked/bot build

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/db/package.json ./packages/db/
COPY apps/web/package.json ./apps/web/
COPY apps/worker/package.json ./apps/worker/
COPY apps/bot/package.json ./apps/bot/
COPY apps/clip-renderer/package.json ./apps/clip-renderer/

RUN pnpm install --frozen-lockfile --prod --filter @warfork-ranked/bot...

FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production

COPY --chown=node:node --from=prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --chown=node:node --from=prod-deps /app/node_modules ./node_modules
COPY --chown=node:node --from=prod-deps /app/packages/shared/package.json ./packages/shared/package.json
COPY --chown=node:node --from=prod-deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --chown=node:node --from=prod-deps /app/packages/db/package.json ./packages/db/package.json
COPY --chown=node:node --from=prod-deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --chown=node:node --from=prod-deps /app/apps/bot/package.json ./apps/bot/package.json
COPY --chown=node:node --from=prod-deps /app/apps/bot/node_modules ./apps/bot/node_modules

COPY --chown=node:node --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --chown=node:node --from=builder /app/packages/db/dist ./packages/db/dist
COPY --chown=node:node --from=builder /app/apps/bot/dist ./apps/bot/dist

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const fs=require('node:fs'); const st=fs.statSync(process.env.BOT_HEALTH_FILE||'/tmp/bot-healthy'); if (Date.now()-st.mtimeMs > 60000) process.exit(1);"]

CMD ["node", "apps/bot/dist/index.js"]
