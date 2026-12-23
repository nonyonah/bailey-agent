# Bailey's WhatsApp door: the webhook, the person, the model and the commerce tools.
#
#   docker build -f agent/Dockerfile -t bailey-agent .
#   docker run -p 8080:8080 \
#     -e WHATSAPP_CLOUD_PHONE_NUMBER_ID=… -e WHATSAPP_CLOUD_ACCESS_TOKEN=… \
#     -e WHATSAPP_CLOUD_APP_SECRET=… -e WHATSAPP_CLOUD_VERIFY_TOKEN=… \
#     -e COMMERCE_API_URL=… -e COMMERCE_API_KEY=… \
#     -e CLERK_SECRET_KEY=… -e AGENT_DATABASE_URL=postgres://… \
#     -e AI_BASE_URL=… -e AI_API_KEY=… -e AI_MODEL=… \
#     bailey-agent
#
# The repository root is the build context, because the service imports the
# commerce package's tool registry, schemas and SDK client from source.
FROM node:22-slim

WORKDIR /app

COPY commerce/package.json commerce/package-lock.json ./commerce/
RUN cd commerce && npm ci --omit=dev --no-audit --no-fund

COPY commerce/src ./commerce/src

COPY agent/package.json agent/tsconfig.json ./agent/
COPY agent/src ./agent/src
COPY agent/scripts ./agent/scripts

RUN chown -R node:node /app
USER node

ENV AGENT_HOST=0.0.0.0 \
    AGENT_PORT=8080

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "agent/scripts/serve.ts"]
