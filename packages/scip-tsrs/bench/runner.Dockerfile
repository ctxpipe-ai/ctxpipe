# The runner image of the scip-tsrs benchmarks (BENCHMARKS.md).
# The build context is packages/scip-tsrs. The first stage builds scip-tsrs
# from the source of the checkout with `cargo build --release --locked` and
# the Rust version of rust-toolchain.toml. The second stage has Node and
# scip-typescript 0.6.2 as the codesearch image has them, pnpm for
# `--pnpm-workspaces`, and the Python scripts that measure and count.
FROM rust:1.100.0-bookworm@sha256:75d26c23c24cc6ea1cdabf0714a6bff8fd7bf3248716043fd7ae86dac7f41b94 AS build
WORKDIR /build
COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
COPY src ./src
# Only the downloaded crates are in a cache. The target folder is not, so
# that each image has the binary of its own source.
RUN --mount=type=cache,id=scip-tsrs-bench-cargo,target=/usr/local/cargo/registry \
    cargo build --release --locked \
  && cp target/release/scip-tsrs /usr/local/bin/scip-tsrs \
  && rm -rf target

# The same Node image as the node-tools stage of apps/codesearch/Dockerfile.
FROM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1
# pnpm 12.18.0 is the `packageManager` version of the pnpm monorepo of
# bench/repos.tsv. Its `engines` field refuses an older pnpm.
# `--before` fixes the dependencies of scip-typescript, which a global install
# takes without a lockfile: its indexes name the svelte that it loads, so a
# later svelte changes the differences of bench/parity-baseline.tsv. This date
# gives svelte 5.61.0. Move the date and the baseline together.
RUN npm install --global --before=2026-12-14T12:00:00Z \
    @sourcegraph/scip-typescript@0.6.2 pnpm@12.18.0 \
  && npm cache clean --force \
  && apt-get update && apt-get install -y --no-install-recommends python3 \
  && rm -rf /var/lib/apt/lists/*
# pnpm must not try to download another pnpm: the runs have no network.
ENV npm_config_manage_package_manager_versions=false
COPY --from=build /usr/local/bin/scip-tsrs /usr/local/bin/scip-tsrs
COPY bench/measure.py bench/count.py bench/report.py /usr/local/bin/
