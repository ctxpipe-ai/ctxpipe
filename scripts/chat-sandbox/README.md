# Workspace chat image

Build with `docker build -t ctxpipe-chat-sandbox:local scripts/chat-sandbox`.
The image pins its Node base and OpenCode, includes Git and GitHub CLI, and
runs as UID/GID 1000 with a writable workspace and home. The backend resolves
`SANDBOX_CHAT_IMAGE` to its image ID, so a rebuilt image gets new sandboxes.

Where it comes from:

- Docker Compose (`deploy` profile): the `chat-sandbox-image` service builds
  it inside the `dind` daemon from this checkout.
- Another Docker host: `deploy.yaml` publishes it as
  `ghcr.io/ctxpipe-ai/chat-sandbox`.
- AWS CDK does not use it: see [Nitro target](#nitro-target).

The image holds no credential, and a sandbox never gets one at runtime. All
sandbox traffic goes through the run's Agent Vault proxy, which adds the GitHub
token and the backend credentials to each request outside the sandbox.

With `NODE_USE_ENV_PROXY`, Node's `fetch` sends each request through a CONNECT
tunnel, also a plain `http://` request. Agent Vault closes a tunnel that
carries plain HTTP. The image loads `node-http-proxy.cjs` through
`NODE_OPTIONS=--import`: that file sends a plain `http://` request to the proxy
in absolute form, as curl and Bun do. OpenCode runs on Bun, so this change is
only for Node processes (for example skill scripts).

## AgentCore target

`docker build --target agentcore scripts/chat-sandbox` builds the image for
AgentCore Runtime. `deploy.yaml` publishes it as
`ghcr.io/ctxpipe-ai/chat-sandbox-agentcore`. Its entry point is
[`agentcore-shim.mjs`](agentcore-shim.mjs) on port 8080. AgentCore sends only
`GET /ping` and `POST /invocations` to a session. The backend reaches the
OpenCode port through the shim: each invocation holds one HTTP request, and
the shim streams the answer back as server-sent events. Commands go through
`InvokeAgentRuntimeCommand`, not through the shim.

AgentCore writes the text of each command to the runtime's CloudWatch log
group, but not the payload of an invocation. Thus the backend stores each
script and each file that it sends in the shim first (the `put` action), and
the command only reads it once, by its id, from a Unix socket in a 0700
folder of `node` (`/tmp/ctxpipe-shim/blobs.sock`): root and `node` can read
it, the ingest agent user cannot. No proxy session and no repository content
is in a command's text.

The memory snapshot holds the shim only. OpenCode starts later as a command.
The shim does not create a secret and does not use Node `crypto`, because a value that
a restored process makes can repeat in each session.

AgentCore runs each command as the image user. In the `agentcore` target,
that user is root, because an ingest sandbox needs root to seal its inputs
and to run its agent as another user (ADR-052). The backend runs each chat
command as `node`. `tini` is PID 1 and reaps orphans; the shim runs as `node`.

## Nitro target

`docker build --target nitro scripts/chat-sandbox` builds the image of an
agent session in a Nitro isolated task (ADR-082). `deploy.yaml` publishes it
as `ghcr.io/ctxpipe-ai/chat-sandbox-nitro` and copies each main build to the
production ECR, where hosted runs it. AWS CDK runs the image from `ghcr.io`. Its entry point is
[`session-agent.mjs`](session-agent.mjs), as root under `tini`.
