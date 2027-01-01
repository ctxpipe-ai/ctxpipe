# Build from monorepo root: docker build -f apps/codesearch/Dockerfile .
#
# The language SDKs are copied from their official images and release binaries
# are downloaded in isolated stages. This keeps package-manager build caches
# separate from application dependencies. The image builds for linux/amd64 and
# linux/arm64. It has no .NET SDK or scip-dotnet: the MSBuild build host of
# scip-dotnet needs a UNIX socket, and a job of the checkout sandbox makes no
# socket, so C# gives the clean skip sandbox_unsupported (ADR-079). Upstream
# publishes scip-clang and scip-ruby only for x86_64. Thus
# apps/codesearch/indexers/Dockerfile builds both for each platform, with
# scip-tsrs (packages/scip-tsrs), and release-assets.txt pins the release of
# that build. Railway pulls
# linux/amd64, and the AWS hosts pull linux/arm64.
#
# The runtime is Debian 13 (Trixie, GLIBC 2.41). The toolchain stages stay on
# Debian 12 images: a binary that links GLIBC 2.36 also runs on 2.41.

# ── Stage 1: Go toolchain and Zoekt binaries ─────────────────────────────────
FROM golang:1.27.4-bookworm@sha256:4fa7c968ba93f1635670522dbb01a2c78150443e1385746924566079f36570ea AS go-tools
# proxy.golang.org sometimes resets a connection in the middle of a module
# download. The "|" in GOPROXY falls back to the origin on any error, and the
# retry keeps the modules that the module cache already holds.
RUN export GOTOOLCHAIN=auto GOBIN=/zoekt-bin GOPROXY='https://proxy.golang.org|direct' && \
    for attempt in 1 2 3 4 5; do \
      go install github.com/sourcegraph/zoekt/cmd/zoekt-index@596c362fcf1388fe0082acfcfc80c4d172efb7c1 && \
      go install github.com/sourcegraph/zoekt/cmd/zoekt-webserver@596c362fcf1388fe0082acfcfc80c4d172efb7c1 && \
      go install github.com/sourcegraph/zoekt/cmd/zoekt@596c362fcf1388fe0082acfcfc80c4d172efb7c1 && exit 0; \
      echo "go install failed (attempt $attempt of 5)" >&2; \
      sleep $((attempt * 5)); \
    done; \
    exit 1

# ── Stage 2: Node toolchain and npm-distributed SCIP tools ───────────────────
# scip-typescript indexes only the TypeScript projects that have .svelte
# files. scip-tsrs (release-assets.txt) indexes the others (ADR-077).
FROM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1 AS node-tools
RUN npm install --global \
    @ast-grep/cli@0.51.3 \
    @sourcegraph/scip-typescript@0.6.2 \
  && npm cache clean --force

# ── Stage 3: Rust toolchain and debian-lsp ───────────────────────────────────
FROM rust:1.99.1-bookworm@sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c AS rust-tools
ARG DEBIAN_LSP_REV=daee711aba7282a6e79344c71dcaf85593c54040
# The crates.io release predates debian-lsp's SCIP feature, so build that
# feature from a pinned upstream revision.
RUN cargo install \
    --git https://github.com/jelmer/debian-lsp \
    --rev "${DEBIAN_LSP_REV}" \
    --locked \
    --no-default-features \
    --features scip \
    --root /opt/debian-lsp \
    debian-lsp \
  && rm -rf /usr/local/cargo/git /usr/local/cargo/registry
# Ship rust-src in the image so std resolves without a download.
RUN rustup component add rust-src \
  && test -d "$(rustc --print sysroot)/lib/rustlib/src/rust/library"

# ── Stage 3b: checkout-sandbox (ADR-079) ─────────────────────────────────────
# The wrapper that runs each indexer, zoekt-index and ast-grep job in a
# sandbox. Alpine links Rust with musl, so the binary is static and needs no
# library of the runtime image.
FROM rust:1.100.0-alpine@sha256:8d0e82abfdf9a38071e07cabc5afba4ddbe077631a80e4e742a760c38beadc33 AS checkout-sandbox
WORKDIR /build
COPY packages/checkout-sandbox/Cargo.toml packages/checkout-sandbox/Cargo.lock packages/checkout-sandbox/rust-toolchain.toml ./
COPY packages/checkout-sandbox/src ./src
RUN cargo build --release --locked \
  && install -m 0755 target/release/checkout-sandbox /checkout-sandbox \
  && ! ldd /checkout-sandbox 2>/dev/null | grep -q '=>'

# ── Stage 4: Dart SDK and scip_dart ─────────────────────────────────────────
FROM dart:3.14.1@sha256:03af67a8d531455f8389a37a5cc58db468406d85e4cbb14d320aa4dabb030c70 AS dart-tools
# renovate: datasource=dart depName=scip_dart
ARG SCIP_DART_VERSION=1.8.1
ENV PUB_CACHE=/opt/pub-cache
# pub makes the package folder 0700. The jobs of the checkout sandbox run as
# job uids (ADR-079), so each of them must read the snapshot.
RUN dart pub global activate scip_dart "${SCIP_DART_VERSION}" \
  && chmod -R a+rX /opt/pub-cache

# ── Stage 5: Official SCIP release binaries ─────────────────────────────────
FROM scratch AS releases

FROM debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS release-tools
ARG TARGETARCH
# Versions and checksums live in release-assets.txt. fetch-releases.sh bounds
# each download (connect, stall and total timeouts, 3 attempts) and fails with
# "Outside service unavailable" when GitHub stays down. CI can pass verified
# files as the `releases` build context (see run-vitest-docker.sh).
RUN --mount=type=bind,source=apps/codesearch/release-assets.txt,target=/release-assets.txt \
    --mount=type=bind,source=apps/codesearch/scripts/fetch-releases.sh,target=/fetch-releases.sh \
    --mount=type=bind,from=releases,target=/releases \
    apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /out /test-out /tmp/releases \
  && TARGETARCH="${TARGETARCH}" bash /fetch-releases.sh /release-assets.txt /tmp/releases /releases \
  && cd /tmp/releases \
  && tar -xzf "scip-go-${TARGETARCH}.tar.gz" -C /out scip-go \
  && tar -xzf "scip-${TARGETARCH}.tar.gz" -C /out scip \
  && tar -xzf "pyrefly-${TARGETARCH}.tar.gz" -C /out pyrefly \
  && cp scip-java /out/ \
  && gzip -dc "rust-analyzer-${TARGETARCH}.gz" > /out/rust-analyzer \
  && cp "scip-clang-${TARGETARCH}" /out/scip-clang \
  && cp "scip-ruby-${TARGETARCH}" /out/scip-ruby \
  && cp "scip-tsrs-${TARGETARCH}" /out/scip-tsrs \
  && tar -xzf "versitygw-${TARGETARCH}.tar.gz" -C /test-out --strip-components=1 --wildcards '*/versitygw' \
  && chmod +x /out/* /test-out/*

# ── Stage 6: JDK 17 and Maven ───────────────────────────────────────────────
# Debian 13 has no JDK 17 package, and its JDK 21 cannot run Gradle wrappers
# before 8.5. The Temurin image keeps JDK 17 and brings its Maven.
FROM maven:3.9.16-eclipse-temurin-17@sha256:1a352420f7aba21f5ad08df31bab55f74c013fb491f1ae8ab1dd7ff9ed698584 AS java-tools

# ── Stage 7: Install application dependencies ────────────────────────────────
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS bun-runtime

FROM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1 AS deps
WORKDIR /app
ENV CI=true
RUN npm install -g --allow-scripts=pnpm pnpm@12.25.1
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml* tsconfig.json ./
COPY patches patches
COPY apps/codesearch/package.json apps/codesearch/package.json
# The pnpm store is a BuildKit cache mount (scripts/checks/README.md, Builds).
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --store-dir /pnpm/store --frozen-lockfile --prod --config.confirmModulesPurge=false

# ── Stage 7b: The small image of an index run ───────────────────────────────
# The runner of an index run of a checkout with no SCIP language, which needs
# only zoekt-index (ADR-081, decision 2). Each isolated task copies its image,
# so a small image starts faster. It has no toolchain and no SCIP indexer.
FROM debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS zoekt-runner
COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun
COPY --from=go-tools /zoekt-bin/zoekt-index /usr/local/bin/zoekt-index
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/codesearch/node_modules ./apps/codesearch/node_modules
COPY tsconfig.json ./
COPY shared ./shared
COPY apps/codesearch/src ./apps/codesearch/src
COPY apps/codesearch/package.json ./apps/codesearch/package.json
COPY apps/codesearch/tsconfig.json ./apps/codesearch/tsconfig.json
RUN useradd --system --uid 10001 --user-group --no-create-home \
    --home-dir /nonexistent --shell /usr/sbin/nologin index-runner
USER 10001
# The build fails when a program or a module of the runner is missing.
RUN command -v zoekt-index \
  && command -v tar \
  && bun -e 'await import("/app/apps/codesearch/src/domain/indexSandbox/runner.ts")'
CMD ["bun", "/app/apps/codesearch/src/domain/indexSandbox/main.ts"]

# ── Stage 8: Production runtime ──────────────────────────────────────────────
FROM debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS runtime
COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun
ENV BUN_INSTALL=/usr/local

# Runtime build tools let indexers resolve and compile real-world projects.
# The Maven wrapper (mvnw) needs unzip and curl (CTX-1921). Without unzip, it
# gets the .tar.gz distribution, which fails a hash pinned for the .zip. Without
# curl or wget, it cannot get a wrapper jar that the repository does not commit.
# The apt packages have no version pins on purpose: Debian stable ships only
# fixes, and a pin breaks when the mirror drops that version. The nightly
# non-portable detector (scripts/checks/non-portable.json) guards the drift.
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    clang \
    cmake \
    composer \
    curl \
    git \
    llvm \
    ninja-build \
    php-cli \
    python3 \
    python3-dev \
    python3-pip \
    python3-venv \
    ruby \
    ruby-dev \
    ruby-bundler \
    unzip \
  && rm -rf /var/lib/apt/lists/*

COPY --from=go-tools /usr/local/go /usr/local/go
COPY --from=go-tools /zoekt-bin/zoekt-index /usr/local/bin/zoekt-index
COPY --from=go-tools /zoekt-bin/zoekt-webserver /usr/local/bin/zoekt-webserver
# The broker loads each Zoekt shard of an index run with it before it serves
# the shard (ADR-081, decision 2): a shard that crashes the load is refused.
COPY --from=go-tools /zoekt-bin/zoekt /usr/local/bin/zoekt
COPY --from=node-tools /usr/local/ /usr/local/
COPY --from=rust-tools /usr/local/cargo /usr/local/cargo
COPY --from=rust-tools /usr/local/rustup /usr/local/rustup
COPY --from=rust-tools /opt/debian-lsp/bin/debian-lsp /usr/local/bin/debian-lsp
COPY --from=dart-tools /usr/lib/dart /usr/lib/dart
COPY --from=dart-tools /opt/pub-cache /opt/pub-cache
COPY --from=java-tools /opt/java/openjdk /opt/java/openjdk
COPY --from=java-tools /usr/share/maven /usr/share/maven
COPY --from=release-tools /out/ /usr/local/bin/
COPY --from=checkout-sandbox /checkout-sandbox /usr/local/bin/checkout-sandbox

# The RUSTUP_* and RUSTC* variables pin the Rust toolchain and the compiler of
# the indexer to the ones of this image. RUSTUP_TOOLCHAIN is the version of
# the rust-tools stage: `rustc --version` below fails the build when they
# differ. The weekly dependency batch moves RUST_VERSION and that stage's
# image together. CTX-1864 tracks the isolation of indexer processes.
# GOTOOLCHAIN=local: the indexers use the Go toolchain of the image.
# renovate: datasource=docker depName=rust
ARG RUST_VERSION=1.99.1
ENV CARGO_HOME=/usr/local/cargo \
    COMPOSER_ALLOW_SUPERUSER=1 \
    COMPOSER_HOME=/opt/composer \
    JAVA_HOME=/opt/java/openjdk \
    PUB_CACHE=/opt/pub-cache \
    CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER="" \
    CARGO_BUILD_RUSTC_WRAPPER="" \
    RUSTC=/usr/local/cargo/bin/rustc \
    RUSTC_WORKSPACE_WRAPPER="" \
    RUSTC_WRAPPER="" \
    RUSTUP_AUTO_INSTALL=0 \
    RUSTUP_HOME=/usr/local/rustup \
    RUSTUP_TOOLCHAIN=${RUST_VERSION} \
    GOPATH=/tmp/ctxpipe-go \
    GOMODCACHE=/tmp/ctxpipe-go/pkg/mod \
    GOCACHE=/tmp/ctxpipe-go/cache \
    GOTOOLCHAIN=local \
    PATH="/opt/java/openjdk/bin:/usr/local/go/bin:/usr/local/cargo/bin:/opt/pub-cache/bin:${PATH}"

# renovate: datasource=packagist depName=davidrjenni/scip-php
ARG SCIP_PHP_VERSION=0.0.2
# scip-php reads its own dependencies from `<its package>/vendor`. A global
# install puts them in the global vendor folder, so a link gives scip-php that
# folder (CTX-1904). The image build installs them: an index run downloads
# nothing.
# v0.0.2 is scip-php's newest release and still constrains google/protobuf to
# <4.33.6, which is affected by the known CVE-2026-6409 audit. Keep PHP matrix
# coverage until upstream ships a release that can consume the fixed major.
# Gradle repositories should use their checked-in wrapper; Debian's Gradle
# 4.4 package is too old for representative modern builds.
RUN ln -s /usr/share/maven/bin/mvn /usr/local/bin/mvn \
  && ln -s /usr/lib/dart/bin/dart /usr/local/bin/dart \
  && composer global require \
    --no-interaction \
    --no-progress \
    --prefer-dist \
    "davidrjenni/scip-php:${SCIP_PHP_VERSION}" \
  && ln -s /opt/composer/vendor/bin/scip-php /usr/local/bin/scip-php \
  && ln -s /opt/composer/vendor /opt/composer/vendor/davidrjenni/scip-php/vendor \
  && test -f /opt/composer/vendor/davidrjenni/scip-php/vendor/autoload.php \
  && composer clear-cache \
  && for binary in \
    go node npm python3 javac mvn rustc cargo clang ruby dart php \
    scip-go scip-typescript pyrefly scip-java \
    scip_dart scip-php debian-lsp rust-analyzer ast-grep scip \
    scip-clang scip-ruby scip-tsrs; \
    do command -v "${binary}"; done \
  && scip-clang --version && scip-ruby --version && pyrefly --version \
  && rustc --version \
  && ! command -v src \
  && ! command -v sourcegraph-cli

WORKDIR /app
ENV CI=true

ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/codesearch/node_modules ./apps/codesearch/node_modules
COPY tsconfig.json ./
COPY shared ./shared
COPY apps/codesearch/src ./apps/codesearch/src
COPY apps/codesearch/scripts ./apps/codesearch/scripts
COPY apps/codesearch/package.json ./apps/codesearch/package.json
COPY apps/codesearch/tsconfig.json ./apps/codesearch/tsconfig.json
# The RDS CA bundle (https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem),
# as in the backend image: on AWS, codesearch reads Aurora with
# sslmode=verify-full, and Aurora certificates chain to these CAs, which are
# not public roots. Bun and Node read this variable.
COPY apps/backend/certs/rds-global-bundle.pem ./apps/backend/certs/rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/app/apps/backend/certs/rds-global-bundle.pem

COPY apps/codesearch/start.sh /start.sh
RUN chmod +x /start.sh

# The user of the runner of an index run in its isolated sandbox (ADR-081,
# decision 2). The index task definition runs the image as this uid, with
# no capability: `bun apps/codesearch/src/domain/indexSandbox/main.ts`.
RUN useradd --system --uid 10001 --user-group --no-create-home \
    --home-dir /nonexistent --shell /usr/sbin/nologin index-runner

RUN mkdir -p /data/zoekt-index /data/repo-cache

EXPOSE 3001
CMD ["/start.sh"]

# ── Stage 9: Vitest (reuses the production toolchain; adds devDependencies) ──
# Build: docker build -f apps/codesearch/Dockerfile --target test -t ctxpipe-codesearch:test .
# Run:   docker run --rm ctxpipe-codesearch:test
FROM runtime AS test
ENV NODE_ENV=development
# The S3-compatible server of the shard store tests (src/test/s3Server.ts).
COPY --from=release-tools /test-out/versitygw /usr/local/bin/versitygw
# The Maven repository of the real Java build test (CTX-1929). The tests run
# with no network, as the indexers do, so this build step indexes the fixture
# once with network, and keeps only what its Maven run got. The test copies
# it into the Maven home of its indexer run.
COPY apps/codesearch/test/fixtures/scip-java-maven /tmp/maven-seed
RUN cd /tmp/maven-seed \
  && JAVA_TOOL_OPTIONS=-Duser.home=/opt/maven-seed scip-java index --output /tmp/maven-seed.scip \
  && test -d /opt/maven-seed/.m2/repository \
  && rm -rf /tmp/maven-seed /tmp/maven-seed.scip
RUN npm install -g --allow-scripts=pnpm pnpm@12.25.1
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml* tsconfig.json ./
COPY patches patches
COPY apps/codesearch/package.json apps/codesearch/package.json
# The runtime stage leaves apps/backend/certs in /app. pnpm refuses a frozen
# install of every importer when apps/backend exists without its package.json,
# so install only codesearch and the root (the trace code of scripts/checks).
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --store-dir /pnpm/store --frozen-lockfile --filter @ctxpipe/codesearch... --filter . --config.confirmModulesPurge=false
COPY apps/codesearch ./apps/codesearch
COPY scripts/ci/check-test-report.mjs ./scripts/ci/check-test-report.mjs
# The trace and result record code (run-vitest-contracts.mjs --trace, --records).
COPY scripts/checks ./scripts/checks
COPY scripts/ci/vitest-launch.mjs ./scripts/ci/vitest-launch.mjs
WORKDIR /app/apps/codesearch
CMD ["pnpm", "run", "test:vitest"]

# Default image (no --target) must stay production; tests use --target test
FROM runtime
