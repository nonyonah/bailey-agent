# The commerce API and its remote MCP endpoint, for a host that scales to zero.
#
# The database is Postgres, reached over the network, because a free host throws
# its filesystem away between messages: a plan somebody created has to outlive the
# instance that took it.
#
#   docker build -t bailey-commerce commerce/
#   docker run -p 8080:8080 \
#     -e COMMERCE_DATABASE_URL=postgres://… \
#     -e COMMERCE_USER_SALT=… -e COMMERCE_APPROVAL_SECRET=… \
#     -e COMMERCE_SESSION_KEY=… -e COMMERCE_REVIEW_BASE_URL=https://… \
#     bailey-commerce
# The web app (frontend/) compiles to static files first; the image then carries
# the bundle, not the toolchain.
FROM node:22-slim AS web

WORKDIR /web

COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY frontend/index.html frontend/tsconfig.json frontend/vite.config.ts frontend/components.json ./
COPY frontend/public ./public
COPY frontend/src ./src
RUN npm run build

FROM node:22-slim

WORKDIR /app

# The merchant adapters drive the stores' own pages, and so does the search path:
# without a browser every one of them refuses before it starts, which the API used
# to report as "commerce service unavailable". Chromium and its system libraries
# are installed here, once, into a path the unprivileged user can read.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production \
    COMMERCE_WEB_DIR=/app/web

# Paths are relative to the repository root, because a host that only takes a
# Dockerfile path builds with the whole repo as its context.
COPY commerce/package.json commerce/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Chromium plus the shared libraries a headless launch needs; --with-deps is what
# turns a missing libnspr4 into a store that cannot be read.
RUN npx playwright install --with-deps chromium \
  && chmod -R a+rX /ms-playwright \
  && rm -rf /var/lib/apt/lists/*

# The signing scripts live outside this package and hold the only path to a key,
# so the image carries them and their one dependency.
COPY integrations/privy/package.json integrations/privy/package-lock.json ./integrations/privy/
RUN cd integrations/privy && npm ci --omit=dev --no-audit --no-fund
# Every module those scripts import, not just the ones that run. transfer-shape.mjs
# and spl-shape.mjs are imported by the senders, and leaving one out of this list is
# a transfer that cannot load -- which is how the first real one failed.
COPY integrations/privy/authorization.mjs integrations/privy/transfer-shape.mjs \
     integrations/privy/spl-shape.mjs \
     integrations/privy/send-stock-swap.mjs integrations/privy/send-solana-swap.mjs \
     ./integrations/privy/

COPY commerce/tsconfig.json ./
COPY commerce/src ./src
COPY commerce/scripts ./scripts
COPY commerce/test ./test
COPY --from=web /web/dist ./web

RUN chown -R node:node /app
USER node

# One port serves /v1, /mcp and the console: a host that scales to zero exposes one.
ENV COMMERCE_HOST=0.0.0.0 \
    COMMERCE_PORT=8080

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "scripts/serve.ts"]
