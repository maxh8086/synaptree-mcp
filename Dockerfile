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
ENV HOME=/home/node
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git python3 python3-venv unixodbc \
  && python3 -m venv /opt/semgrep \
  && /opt/semgrep/bin/pip install --no-cache-dir semgrep==1.187.0 \
  && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
# postinstall runs scripts/setup-egm-bridge.js, so the script must exist before npm ci.
COPY scripts/setup-egm-bridge.js ./scripts/
RUN npm ci --omit=dev \
  && rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32 \
  && npm cache clean --force
# Optional packages for image and PDF OCR. Each runtime switch is off by default. Build with
# --build-arg WITH_OCR=1, then set SYNAPTREE_IMAGE_OCR=1 and/or SYNAPTREE_PDF_OCR=1 at run time.
# Tesseract versions match OCR_PACKAGES in src/image-ocr.js; scripts stay off.
ARG WITH_OCR=0
RUN if [ "$WITH_OCR" = "1" ]; then \
    npm install --no-save --omit=dev --ignore-scripts tesseract.js@7.0.0 tesseract.js-core@7.0.0 @tesseract.js-data/eng@1.0.0 \
    && npm cache clean --force; \
  fi
ENV SYNAPTREE_SEMGREP_CMD=/opt/semgrep/bin/semgrep
COPY src/ ./src/
COPY client/ ./client/
COPY rules/ ./rules/
COPY --from=ui /app/src/ui/dist ./src/ui/dist
RUN mkdir -p /app/data /home/node && chown -R node:node /app/data /home/node
VOLUME /app/data
EXPOSE 8787
USER node
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/cli.js", "serve"]
