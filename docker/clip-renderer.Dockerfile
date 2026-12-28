# syntax=docker/dockerfile:1

FROM node:22-trixie-slim AS base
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
COPY apps/clip-renderer ./apps/clip-renderer

RUN pnpm --filter @warfork-ranked/shared build \
  && pnpm --filter @warfork-ranked/db build \
  && pnpm --filter @warfork-ranked/clip-renderer build

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/db/package.json ./packages/db/
COPY apps/web/package.json ./apps/web/
COPY apps/worker/package.json ./apps/worker/
COPY apps/bot/package.json ./apps/bot/
COPY apps/clip-renderer/package.json ./apps/clip-renderer/

RUN pnpm install --frozen-lockfile --prod --filter @warfork-ranked/clip-renderer...

FROM debian:trixie-slim AS snd-openal-builder
ARG WARFORK_QFUSION_COMMIT=82128e31f1593d3929efcbb93b7f3f806b1b3f85

RUN apt-get update && apt-get install -y --no-install-recommends \
    cmake \
    build-essential \
    git \
    ca-certificates \
    libopenal-dev \
    libogg-dev \
    libvorbis-dev \
    libcurl4-openssl-dev \
    libfreetype-dev \
    libsdl2-dev \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /src/warfork-qfusion
RUN git init -q \
  && git remote add origin https://github.com/TeamForbiddenLLC/warfork-qfusion.git \
  && git fetch --depth 1 origin "${WARFORK_QFUSION_COMMIT}" \
  && git checkout -q FETCH_HEAD

COPY docker/patches/warfork-snd-openal-loopback.patch /tmp/warfork-snd-openal-loopback.patch
RUN git apply /tmp/warfork-snd-openal-loopback.patch \
  && cmake -S source -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
  && cmake --build build --target snd_openal -j"$(nproc)" \
  && mkdir -p /out \
  && SO_PATH="$(find /src/warfork-qfusion -name 'libsnd_openal_x86_64.so' | head -n 1)" \
  && test -n "${SO_PATH}" \
  && cp "${SO_PATH}" /out/libsnd_openal_x86_64.so \
  && chmod 755 /out/libsnd_openal_x86_64.so \
  && ldd /out/libsnd_openal_x86_64.so \
  && ! ldd /out/libsnd_openal_x86_64.so | grep -q "not found"

FROM node:22-trixie-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV LIBGL_ALWAYS_SOFTWARE=1
ENV MESA_LOADER_DRIVER_OVERRIDE=zink
ENV GALLIUM_DRIVER=zink
ENV VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json

RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb \
    xauth \
    xdotool \
    pulseaudio \
    pulseaudio-utils \
    mesa-utils \
    mesa-vulkan-drivers \
    libgl1-mesa-dri \
    libglx-mesa0 \
    libgl1 \
    libopenal1 \
    libsdl2-2.0-0 \
    libcurl4 \
    libfreetype6 \
    fonts-dejavu-core \
    ffmpeg \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY --from=snd-openal-builder /out/libsnd_openal_x86_64.so /usr/local/lib/warfork-clip/libsnd_openal_x86_64.so

COPY docker/clip-renderer-entrypoint.sh /usr/local/bin/clip-renderer-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/clip-renderer-entrypoint.sh \
  && chmod +x /usr/local/bin/clip-renderer-entrypoint.sh

COPY --chown=node:node --from=prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --chown=node:node --from=prod-deps /app/node_modules ./node_modules
COPY --chown=node:node --from=prod-deps /app/packages/shared/package.json ./packages/shared/package.json
COPY --chown=node:node --from=prod-deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --chown=node:node --from=prod-deps /app/packages/db/package.json ./packages/db/package.json
COPY --chown=node:node --from=prod-deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --chown=node:node --from=prod-deps /app/apps/clip-renderer/package.json ./apps/clip-renderer/package.json
COPY --chown=node:node --from=prod-deps /app/apps/clip-renderer/node_modules ./apps/clip-renderer/node_modules

COPY --chown=node:node --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --chown=node:node --from=builder /app/packages/db/dist ./packages/db/dist
COPY --chown=node:node --from=builder /app/apps/clip-renderer/dist ./apps/clip-renderer/dist

RUN mkdir -p /var/lib/warfork-ranked/clip-assets/basewf /var/lib/warfork-ranked/clip-scratch \
  && chown -R node:node /var/lib/warfork-ranked

USER node

ENTRYPOINT ["/usr/local/bin/clip-renderer-entrypoint.sh"]
CMD ["node", "apps/clip-renderer/dist/index.js"]
