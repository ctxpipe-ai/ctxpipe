# Build from monorepo root: docker build -f apps/backend/Dockerfile .
FROM node:26.13.1-alpine3.24@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS opencode
RUN npm install -g opencode-ai@1.19.6

# The converter of the knowledge plane (apps/backend/converter, CTX-1433),
# also the secret scrubber of each model call (`--scrub`, ADR-072): one
# static musl binary, so the runtime image needs no Rust and no library.
# Two layers: the dependencies (Kingfisher, vectorscan, the parsers) build
# from Cargo.toml and Cargo.lock with an empty main, so a change of the
# source rebuilds only the converter crate. g++ gives the static C++ runtime
# that vectorscan links; curl downloads the vectorscan prebuilt, which its
# build script checks by SHA-256.
FROM rust:1.99.1-alpine3.22@sha256:9a744dc47d1ac2a7d17fc3cedfc8b4928b1696dfcba3274ab25bfb40988a9ff0 AS converter
RUN apk add --no-cache musl-dev g++ curl
WORKDIR /converter
COPY apps/backend/converter/Cargo.toml apps/backend/converter/Cargo.lock apps/backend/converter/rust-toolchain.toml ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs \
  && cargo build --release --locked && rm -rf src
# The binary holds the rules and the word list of this crate: the image carries
# their notices and license texts.
RUN mkdir -p /licenses/kingfisher-rules \
  && cd /usr/local/cargo/registry/src/*/kingfisher-rules-* \
  && cp LICENSE generated/NOTICES.txt data/betterleaks-words.md \
    data/wordfreq-NOTICE.md data/wordfreq-LICENSE.txt /licenses/kingfisher-rules/
COPY apps/backend/converter ./
# COPY keeps the times of the files, which can be older than the build of
# the empty main: touch them, so that Cargo builds the real source.
RUN touch build.rs src/*.rs && cargo build --release --locked

FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS deps
WORKDIR /app
ENV CI=true
# Node runs the lifecycle scripts: Bun can stall in them.
RUN apk add --no-cache nodejs
# pnpm 12 is a native binary. --trust lets its install script link that binary,
# so neither Bun nor Node runs pnpm itself.
RUN bun install -g --trust pnpm@12.25.1
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml* tsconfig.json ./
COPY patches patches
COPY apps/backend/package.json apps/backend/package.json
# apps/backend links @ctxpipe/visual-review and ctxpipe (workspace:*, dev
# dependencies).
# pnpm 11.28.13 and later stop a frozen install when the manifest of a linked
# workspace package is missing, even under --prod. --filter-prod keeps that
# package's own dependencies out of the image.
COPY packages/visual-review/package.json packages/visual-review/package.json
COPY packages/cli/package.json packages/cli/package.json
# The pnpm store is a BuildKit cache mount (scripts/checks/README.md, Builds).
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --store-dir /pnpm/store --frozen-lockfile --prod --filter-prod @ctxpipe/backend... --config.confirmModulesPurge=false

# Production stage — Bun runs TypeScript natively, no tsc compilation needed
FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b
WORKDIR /app
ENV CI=true
ENV NODE_ENV=production
ENV PATH="/usr/local/bin:${PATH}"
# GNU find: TanStack sandbox watch on Linux exec-polls with `find -printf`.
# OpenCode: `opencodeText` spawns `opencode serve` in the local-process sandbox.
# git: clone-tree and paste-URL hydrate/explorer spawn the git CLI.
# postgresql17-client: the cutover copy (src/scripts/copyDatabase.ts) runs
# pg_dump and pg_restore in a one-off task of this image.
# libatomic: the copied Node 26 binary needs it on x86_64, and the Bun image
# has none.
RUN apk add --no-cache findutils git libatomic postgresql17-client
COPY --from=opencode /usr/local/bin/ /usr/local/bin/
COPY --from=opencode /usr/local/lib/node_modules/ /usr/local/lib/node_modules/
# The build fails here, not a process at start, when a library of node is missing.
RUN node --version
# The server starts the secret scrubber of this binary before it serves.
COPY --from=converter /converter/target/release/ctxpipe-convert /usr/local/bin/ctxpipe-convert
RUN ctxpipe-convert --version
COPY --from=converter /licenses /licenses
COPY licenses /licenses
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/backend/node_modules ./apps/backend/node_modules
COPY tsconfig.json ./
COPY shared ./shared
# The knowledge plane settings rule, shared with @ctxpipe/aws-cdk. It has no imports.
COPY packages/aws-cdk/src/internal/knowledge-plane-settings.ts ./packages/aws-cdk/src/internal/knowledge-plane-settings.ts
COPY apps/backend/src ./apps/backend/src
# The RDS CA bundle (https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem).
# Aurora certificates chain to these CAs, which are not public roots. The
# OpenWorkflow driver (the postgres package) reads no sslrootcert from the
# URL, so the process must trust the bundle. Bun and Node read this variable.
COPY apps/backend/certs/rds-global-bundle.pem ./apps/backend/certs/rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/app/apps/backend/certs/rds-global-bundle.pem
COPY apps/backend/ingest-skills ./apps/backend/ingest-skills
COPY apps/backend/public ./apps/backend/public
COPY apps/backend/migrations ./apps/backend/migrations
COPY apps/backend/openworkflow.config.ts ./apps/backend/openworkflow.config.ts
COPY apps/backend/package.json ./apps/backend/package.json
COPY apps/backend/tsconfig.json ./apps/backend/tsconfig.json
EXPOSE 3000
CMD ["bun", "run", "apps/backend/src/server.ts"]
