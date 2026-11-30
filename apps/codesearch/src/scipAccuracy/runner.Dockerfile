# The runner image of the pyrefly accuracy harness (ADR-078, decision 6).
# It holds the oracle as the codesearch image had it before the switch:
# scip-python 0.6.8 on Node 26 with the Debian trixie python3 (3.13). The
# harness mounts the pyrefly binary read-only; the image has no pyrefly.
# measure.py runs one indexer and records its exit code, wall time and peak
# RSS. Each base image is pinned by digest (the same digests as
# apps/codesearch/Dockerfile).
FROM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1 AS node-tools
RUN npm install --global @sourcegraph/scip-python@0.6.8 \
  && npm cache clean --force

FROM debian:trixie-20261104-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2
# Node needs libatomic1. scip-python runs `pip list` to find the third-party
# packages, as in the codesearch image.
RUN apt-get update && apt-get install -y --no-install-recommends \
    libatomic1 \
    python3 \
    python3-pip \
  && rm -rf /var/lib/apt/lists/*
COPY --from=node-tools /usr/local/ /usr/local/
# When pyproject.toml gives no project version, scip-python runs
# `git rev-parse HEAD`. In codesearch, that gave the commit SHA (difference
# class 5 of ADR-078 decision 7). The checkouts of the harness have no `.git`,
# and without an answer scip-python stops with a TypeError. This stub answers
# `.`, the version that pyrefly writes, so that class 5 does not hide the
# other differences.
RUN printf '#!/bin/sh\necho .\n' > /usr/local/bin/git \
  && chmod 755 /usr/local/bin/git
COPY measure.py /usr/local/bin/measure.py
