# Cursor Cloud Agent: Docker + Compose for `pnpm dev:infra` (see
# https://cursor.com/docs/cloud-agent/setup — "Running Docker" / recommended Dockerfile).
# Paths in environment.json `build` are relative to `.cursor`.

# Held on Ubuntu 24.04 (noble): the docker-ce and docker-ce-cli pins below are noble packages, and Docker publishes
# 28.5.2 for no later Ubuntu. The hold ends when those pins move to a Docker release built for 26.04 (resolute).
FROM ubuntu:noble-20261110.1@sha256:882e1e56091c9ffbc70c026ff5935fe85d3c91ad155917865ba2ffa23ede1560

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    git \
    sudo \
    unzip \
  && rm -rf /var/lib/apt/lists/*

########################################################
# NODE + PNPM (the pnpm of packageManager)
########################################################

RUN curl -fsSL https://deb.nodesource.com/setup_26.x | bash - \
  && apt-get update && apt-get install -y --no-install-recommends nodejs=26.13.1-1nodesource1 \
  && rm -rf /var/lib/apt/lists/*

# Node 25 and later do not bundle Corepack, so install the pnpm of packageManager with npm.
RUN npm install --global --allow-scripts=pnpm pnpm@12.27.0

########################################################
# BUN (repo engines + backend/codesearch dev scripts use `bun`)
########################################################

RUN curl -fsSL https://bun.sh/install | bash \
  && install -m 0755 /root/.bun/bin/bun /usr/local/bin/bun

########################################################
# DOCKER INSTALLATION (Cursor docs — complex setups)
########################################################

RUN install -m 0755 -d /etc/apt/keyrings && \
    curl --retry 3 --retry-delay 5 -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg && \
    chmod a+r /etc/apt/keyrings/docker.gpg && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \
    $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | tee /etc/apt/sources.list.d/docker.list > /dev/null && \
    apt-get update && \
    apt-get install -y \
    docker-ce=5:28.5.2-1~ubuntu.24.04~noble \
    docker-ce-cli=5:28.5.2-1~ubuntu.24.04~noble \
    containerd.io \
    docker-buildx-plugin \
    docker-compose-plugin \
    && rm -rf /var/lib/apt/lists/*

RUN apt-get update && apt-get install -y fuse-overlayfs && rm -rf /var/lib/apt/lists/*
# Keep storage-driver only in daemon.json. start.sh must not also pass
# --storage-driver=fuse-overlayfs or dockerd exits with a config conflict.
RUN mkdir -p /etc/docker && \
    printf '%s\n' '{' \
    '  "storage-driver": "fuse-overlayfs"' \
    '}' > /etc/docker/daemon.json
RUN apt-get update && apt-get install -y iptables && rm -rf /var/lib/apt/lists/*
RUN update-alternatives --set iptables /usr/sbin/iptables-legacy && \
    update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy

########################################################
# CONFIG UBUNTU USER (Cursor docs)
########################################################

RUN mkdir -p /etc/ssh/sshd_config.d && \
    echo 'PasswordAuthentication no\nChallengeResponseAuthentication no\nUsePAM no' > /etc/ssh/sshd_config.d/disable_password_auth.conf

RUN id -u ubuntu &>/dev/null || useradd -m -s /bin/bash ubuntu
RUN groupadd -f docker && usermod -aG docker ubuntu
RUN usermod -aG sudo ubuntu
RUN echo "ubuntu ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/ubuntu
RUN echo "ubuntu:ubuntu" | chpasswd

WORKDIR /workspace
