# openai-mcp: remote MCP server and web app for OpenAI image generation, speech and transcription, with OAuth 2.1
# and OpenID sign-in.
# Base image pinned by tag and digest.
FROM node:24.22.1-alpine3.24@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53 AS base

FROM base AS build
WORKDIR /build
COPY package.json package-lock.json ./
# No lifecycle scripts from the dependency tree; the build is tsc for the server and Vite for the web app.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json vite.config.ts LICENSE ./
COPY src ./src
COPY web ./web
RUN npm run build \
 && mkdir -p /opt/openai-mcp \
 && cp -r dist package.json package-lock.json LICENSE /opt/openai-mcp/
WORKDIR /opt/openai-mcp
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force

FROM base
ARG REVISION=unknown
ARG SOURCE_URL=
LABEL org.opencontainers.image.title="openai-mcp" \
      org.opencontainers.image.description="Remote MCP server and web app for OpenAI images, speech and transcription" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.source="${SOURCE_URL}"
# The runtime needs only node: drop the package managers to shrink the attack surface.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir -p /data \
 && chown 1000:1000 /data \
 && chmod 700 /data
COPY --from=build /opt/openai-mcp /app
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data
USER 1000:1000
WORKDIR /app
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "/app/dist/index.js"]
