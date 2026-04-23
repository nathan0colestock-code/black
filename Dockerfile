FROM node:20-bookworm-slim

WORKDIR /app

# Install build tools for native modules (better-sqlite3, sqlite-vec) plus
# curl + tar, needed to fetch the litestream release tarball.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ curl ca-certificates tar \
  && rm -rf /var/lib/apt/lists/*

# Install litestream for continuous SQLite replication to R2.
ARG LITESTREAM_VERSION=0.3.13
RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) lsarch=amd64 ;; \
      arm64) lsarch=arm64 ;; \
      *) echo "unsupported arch: $arch" && exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/litestream.tar.gz \
      "https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-v${LITESTREAM_VERSION}-linux-${lsarch}.tar.gz"; \
    tar -xzf /tmp/litestream.tar.gz -C /usr/local/bin litestream; \
    rm /tmp/litestream.tar.gz; \
    litestream version

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

# Data lives on a mounted volume — not baked into the image.
RUN mkdir -p /data
ENV DATA_DIR=/data
ENV NODE_ENV=production
ENV PORT=3749

EXPOSE 3749
CMD ["litestream", "replicate", "-exec", "node server.js", "-config", "/app/litestream.yml"]
