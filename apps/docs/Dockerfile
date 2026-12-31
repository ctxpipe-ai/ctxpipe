# Build from monorepo root: docker build -f apps/docs/Dockerfile .
FROM node:26.13.1-alpine3.24@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS deps
WORKDIR /app
ENV CI=true
RUN npm install -g --allow-scripts=pnpm pnpm@12.25.1
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml* ./
COPY patches patches
COPY apps/docs/package.json apps/docs/package.json
# The pnpm store is a BuildKit cache mount (scripts/checks/README.md, Builds).
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --store-dir /pnpm/store --frozen-lockfile --filter @ctxpipe/docs...

FROM node:26.13.1-alpine3.24@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS builder
WORKDIR /app
ENV CI=true
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/docs/node_modules ./apps/docs/node_modules
COPY apps/docs ./apps/docs
# The runbook "Deploy ctxpipe to AWS with an agent" renders this file.
COPY packages/cli/src/aws/questions.json ./packages/cli/src/aws/questions.json
RUN cd apps/docs && npm run build

# Production stage
FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b
WORKDIR /app
ENV CI=true
ENV NODE_ENV=production
COPY --from=builder /app/apps/docs/.next/standalone ./
COPY --from=builder /app/apps/docs/.next/static ./apps/docs/.next/static
COPY --from=builder /app/apps/docs/public ./apps/docs/public
COPY licenses /licenses
# The standalone output leaves out the README.md, which names the license of
# each library in the package.
COPY --from=deps /app/node_modules/.pnpm/@img+sharp-libvips-*/node_modules/@img/sharp-libvips-*/README.md /licenses/libvips/
EXPOSE 3003
ENV PORT=3003
CMD ["bun", "run", "apps/docs/server.js"]
