# The agent workspace of an answer-only task. The B1+ arm mounts the corpus
# at /app/org; the CTX arm gets this empty workspace and the ctxpipe MCP.
FROM public.ecr.aws/docker/library/python:3.12-slim-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates curl git procps ripgrep \
  && rm -rf /var/lib/apt/lists/*

# Claude Code at claudeCodeVersion of arms.json: Harbor then skips its install
# in each trial (it took a median of 146 s of each run of about 3 minutes).
RUN curl -fsSL https://downloads.claude.ai/claude-code-releases/bootstrap.sh | bash -s -- 2.1.332 \
  && /root/.local/bin/claude --version

WORKDIR /app
