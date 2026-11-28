FROM node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS node-base

RUN npm install --global --ignore-scripts --no-audit --no-fund --cache /tmp/npm-install-cache npm@11.21.3 \
    && rm -rf /tmp/npm-install-cache

FROM node-base AS dependencies

WORKDIR /app/simulator
COPY simulator/package.json simulator/package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts \
    && find node_modules/pokemon-showdown -type f -name '*.js.map' -delete

FROM node-base AS runtime

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3001

WORKDIR /app

COPY --from=dependencies /app/simulator/node_modules ./simulator/node_modules
COPY simulator/package.json ./simulator/
COPY --chown=node:node simulator/src ./simulator/src
COPY --chown=node:node explorer-api/package.json ./explorer-api/package.json
COPY --chown=node:node explorer-api/src ./explorer-api/src

USER node
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3001/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "explorer-api/src/server.js"]
