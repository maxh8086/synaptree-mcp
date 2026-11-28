# syntax=docker/dockerfile:1
FROM node:22-alpine AS ui
WORKDIR /app/ui
COPY ui/package*.json ./
RUN npm ci
COPY ui/ ./
# vite.config.js writes to ../src/ui/dist
RUN mkdir -p /app/src/ui && npm run build

# Debian, not Alpine: the embedding runtime (onnxruntime-node) ships glibc binaries only.
FROM node:22-bookworm-slim
ENV NODE_ENV=production
# CPU only: do not download the CUDA execution provider.
ENV ONNXRUNTIME_NODE_INSTALL=skip
ENV HOST=0.0.0.0
WORKDIR /app
COPY package*.json ./
# postinstall runs scripts/setup-egm-bridge.js, so the script must exist before npm ci.
COPY scripts/setup-egm-bridge.js ./scripts/
RUN apt-get update   && apt-get install -y --no-install-recommends ca-certificates git unixodbc   && rm -rf /var/lib/apt/lists/*   && npm ci --omit=dev   && rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32   && npm cache clean --force
COPY src/ ./src/
COPY client/ ./client/
COPY --from=ui /app/src/ui/dist ./src/ui/dist
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME /app/data
EXPOSE 8787
USER node
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/cli.js", "serve"]
