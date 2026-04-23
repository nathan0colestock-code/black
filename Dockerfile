FROM node:20-bookworm-slim

WORKDIR /app

# Install build tools for native modules (better-sqlite3, sqlite-vec)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

# Data lives on a mounted volume — not baked into the image.
RUN mkdir -p /data
ENV DATA_DIR=/data
ENV NODE_ENV=production
ENV PORT=3749

EXPOSE 3749
CMD ["node", "server.js"]
