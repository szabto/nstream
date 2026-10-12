# syntax=docker/dockerfile:1
# nStream (nCore streamer) for a Linux NAS with an NVIDIA GPU — see docs/DOCKER.md.
#
#   docker buildx build --platform linux/amd64 -t nstream:latest --load .
#
# Stage 1 builds the web UI and a production node_modules on Debian bookworm (glibc 2.36, older
# than the runtime's 2.39, so prebuilt native addons — utp-native, node-datachannel — load fine).
# Stage 2 is the NVIDIA CUDA *base* image (only CUDA's env wiring + cudart, ~100 MB): NVENC/NVDEC
# and libcuda come from the host driver via the NVIDIA Container Toolkit, and jellyfin-ffmpeg
# dlopen()s them, so the multi-GB "runtime" image (cuBLAS, NPP, …) would be dead weight.

ARG NODE_VERSION=25
ARG CUDA_BASE=nvidia/cuda:12.9.1-base-ubuntu24.04

FROM node:${NODE_VERSION}-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./web
COPY src ./src
COPY tsconfig.json ./
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM ${CUDA_BASE} AS runtime
# jellyfin-ffmpeg 7 from Jellyfin's official apt repo: FFmpeg 7.1 built with nvenc/nvdec/cuvid,
# the CUDA filters (scale_cuda, and Jellyfin's tonemap_cuda for GPU HDR→SDR), plus zscale,
# libx264, OpenCL/Vulkan tone-mappers. Pinned for reproducible builds; bump deliberately.
ARG JELLYFIN_FFMPEG_VERSION=7.1.4-3-noble
ARG APP_UID=1000
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg libatomic1; \
    install -d -m 0755 /etc/apt/keyrings; \
    curl -fsSL https://repo.jellyfin.org/jellyfin_team.gpg.key | gpg --dearmor -o /etc/apt/keyrings/jellyfin.gpg; \
    printf 'Types: deb\nURIs: https://repo.jellyfin.org/ubuntu\nSuites: noble\nComponents: main\nArchitectures: %s\nSigned-By: /etc/apt/keyrings/jellyfin.gpg\n' "$(dpkg --print-architecture)" \
      > /etc/apt/sources.list.d/jellyfin.sources; \
    apt-get update; \
    apt-get install -y --no-install-recommends "jellyfin-ffmpeg7=${JELLYFIN_FFMPEG_VERSION}"; \
    ln -s /usr/lib/jellyfin-ffmpeg/ffmpeg /usr/local/bin/ffmpeg; \
    ln -s /usr/lib/jellyfin-ffmpeg/ffprobe /usr/local/bin/ffprobe; \
    apt-get purge -y --auto-remove gnupg; \
    rm -rf /var/lib/apt/lists/*; \
    # the base image ships an `ubuntu` user on uid 1000; the app gets that uid instead
    if id ubuntu >/dev/null 2>&1; then userdel -r ubuntu; fi; \
    useradd --uid "${APP_UID}" --user-group --no-create-home --home-dir /data --shell /usr/sbin/nologin nstream; \
    install -d -o nstream -g nstream -m 0750 /data

# Node binary only (needs libatomic1, installed above); npm is not needed at runtime.
COPY --from=build /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/web/dist ./web/dist
COPY package.json ./
COPY src ./src

# video = NVENC/NVDEC libraries, compute = libcuda (CUDA filters), utility = nvidia-smi.
# NVIDIA_DISABLE_REQUIRE: the base image's "cuda>=12.9" driver check is irrelevant — nothing here
# uses the CUDA runtime; NVENC/NVDEC only need a driver new enough for jellyfin-ffmpeg (docs).
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8080 \
    HOST=0.0.0.0 \
    ENCODER=auto \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,video,utility \
    NVIDIA_DISABLE_REQUIRE=1

USER nstream
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1
STOPSIGNAL SIGTERM
CMD ["node", "src/main.ts"]
