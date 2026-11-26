FROM node:22.16.0-bookworm-slim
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
