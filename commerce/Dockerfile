# The commerce API and its remote MCP endpoint in one container, for a host that
# scales to zero.
#
# SQLite is the database, and a scale-to-zero host throws the filesystem away
# between runs, so the entrypoint wraps the server in Litestream: the latest
# snapshot is restored from object storage on boot and the WAL is streamed back
# out as it fills.
#
#   docker build -t bailey-commerce commerce/
#   docker run -p 8080:8080 \
#     -e COMMERCE_PORT=8080 \
#     -e COMMERCE_DB=/data/commerce.db \
#     -e LITESTREAM_REPLICA_URL=s3://bucket/bailey-commerce \
#     -e AWS_ACCESS_KEY_ID=… -e AWS_SECRET_ACCESS_KEY=… \
#     -e AWS_ENDPOINT_URL=https://….r2.cloudflarestorage.com \
#     bailey-commerce
FROM node:22-slim

# Litestream is the difference between a plan a judge created and one that
# vanished when the instance slept.
ARG LITESTREAM_VERSION=v0.3.13
ARG TARGETARCH=amd64
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL "https://github.com/benbjohnson/litestream/releases/download/${LITESTREAM_VERSION}/litestream-${LITESTREAM_VERSION#v}-linux-${TARGETARCH}.tar.gz" \
       | tar -C /usr/local/bin -xz litestream \
    && litestream version

WORKDIR /app

# Chromium is not baked in: the stock and MCP paths never launch a browser, and a
# paid host's image size is better spent on the app. A deployment that needs the
# merchant adapters installs browsers itself.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY test ./test

# Litestream keeps the database in object storage between cold starts.
COPY deploy/litestream.yml /etc/litestream.yml
COPY deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh \
    && mkdir -p /data \
    && chown -R node:node /data /app

USER node

# The API serves /v1, /mcp and the console on one port: a host that scales to zero
# exposes exactly one.
ENV COMMERCE_HOST=0.0.0.0 \
    COMMERCE_PORT=8080 \
    COMMERCE_DB=/data/commerce.db

EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "scripts/serve.ts"]
