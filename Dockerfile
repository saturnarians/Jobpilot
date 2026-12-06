# Stages: production-deps → production (deploy/compose.production.yml), then the development image last so
# `docker compose up` (docker-compose.yml) keeps building it by default.

# ---- Production dependencies: runtime packages only; the native SQLite module is compiled here.
FROM node:24-bookworm-slim AS production-deps
ENV PNPM_HOME="/pnpm" PATH="/pnpm:$PATH"
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@10.18.3 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

# ---- Theme build: compiles the Tailwind utilities used in the page templates (needs dev dependencies;
# --ignore-scripts skips the native SQLite build, which this stage does not use).
FROM node:24-bookworm-slim AS theme-build
ENV PNPM_HOME="/pnpm" PATH="/pnpm:$PATH"
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.18.3 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY apps/api/src/pages ./apps/api/src/pages
COPY packages/theme ./packages/theme
RUN pnpm theme:build

# ---- Production runtime: no compilers, no tests, no dev dependencies. Chromium is for the worker's form
# prefill (Stagehand); the API process never launches it. Debian's chromium package exists for amd64 and arm64.
FROM node:24-bookworm-slim AS production
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 JOBPILOT_CHROME_PATH=/usr/bin/chromium
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-liberation ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=production-deps /app/node_modules ./node_modules
COPY package.json ./
COPY apps ./apps
COPY packages ./packages
COPY --from=theme-build /app/packages/theme/dist ./packages/theme/dist
RUN mkdir -p /app/.data /app/.private/cvs && chown -R node:node /app/.data /app/.private
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--experimental-strip-types", "apps/api/src/server.ts"]

# ---- Development image (docker-compose.yml): full workspace, dev dependencies, tests.
FROM node:24-bookworm-slim AS development
ENV PNPM_HOME="/pnpm" PATH="/pnpm:$PATH" NODE_ENV=development
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@10.18.3 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
COPY tests ./tests
COPY scripts ./scripts
COPY services ./services
COPY types ./types
COPY docs ./docs
COPY PHASES.md README.md memory.md ./
RUN pnpm install --frozen-lockfile
RUN mkdir -p /app/.data /app/.private/cvs && chown -R node:node /app
USER node
EXPOSE 3000
CMD ["pnpm", "dev"]
