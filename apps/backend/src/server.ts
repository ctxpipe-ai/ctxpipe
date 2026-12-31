import "./observability/register.js"
import type { Serve } from "bun"

import { createApp } from "./app/app.js"
import { encryptStoredProviderTokens } from "./auth/encrypt-stored-tokens.js"
import { parseEnv } from "./config/env.js"
import { closeDb } from "./db/client.js"
import { writeModelCosts } from "./domain/model-cost-writer.js"
import { startNitroBroker } from "./domain/workspaces/nitro-runtime.js"
import {
  refuseVercelSandboxRows,
  warnIfUnsandboxed,
} from "./domain/workspaces/sandbox-provider.js"
import { checkModelSettings } from "./knowledge-plane/model-settings.js"
import { encryptStoredConnectionSecrets } from "./models/encrypt-stored-connection-secrets.js"
import { flushEvlog, log } from "./observability/logger.js"
import { shutdownOtel } from "./observability/otel.js"
import { scrubForModel } from "./retrieval/services/scrubForModel.js"
import {
  handleWebSocketProxy,
  type UiProxyWebSocketData,
  uiProxyWebSocketHandlers,
} from "./routes/ui.js"
import {
  type ConversationWebSocketData,
  conversationWebSocketHandlers,
  handleConversationWebSocket,
  isWorkspaceChatWebSocketRequest,
} from "./routes/v1/conversation-websocket.js"

const env = parseEnv(process.env as Record<string, string | undefined>)
warnIfUnsandboxed()
// A model setting with no default for the chosen provider logs its name.
checkModelSettings()
const app = createApp()
// Before the server serves a request: `createApp` opened the database. The
// top-level await holds the export, so Bun does not listen on a refusal.
await refuseVercelSandboxRows()
// Nitro: the pool of agent tasks and its sweep (ADR-082). A failed start
// logs an error and tries again each minute.
void startNitroBroker()
// Start the secret scrubber now, but do not wait for it. Its rule compile
// takes about 40 s on 0.25 vCPU, and a server that listens that late fails
// the health check of the load balancer (CTX-1774). A model call before the
// end of the compile waits in the queue of the scrubber, so no text goes to
// a model unscrubbed (ADR-072). When the scrubber stops before it answers
// this first request (it cannot start, or it fails during the compile), the
// server stops, so that a deploy with a broken scrubber fails.
scrubForModel("").catch((error: unknown) => {
  log.error({
    step: "secret-scrubber.start-failed",
    message: error instanceof Error ? error.message : String(error),
  })
  void flushEvlog().finally(() => process.exit(1))
})
// The model cost of each organization, once a minute. The timer does not keep
// the process alive.
setInterval(() => void writeModelCosts(), 60_000).unref()
// Not at the start: a task of the release before CTX-2476 or CTX-2518 stores
// plain text until it stops, and it cannot read an encrypted value. If one
// still runs at the first run, a user who connects GitHub there authorizes the
// App again, and a Confluence sync there fails until a new task runs it. After
// a rollback, Confluence works again when Forge sends its next token, and the
// OAuth client secret must be saved again.
setInterval(() => {
  void encryptStoredProviderTokens()
  void encryptStoredConnectionSecrets()
}, 15 * 60_000).unref()
let shuttingDown = false

async function shutdownResources() {
  if (shuttingDown) return
  shuttingDown = true
  // The telemetry does not wait for the last model costs: the database can be
  // slow to answer. The second flush sends the log of a failed write.
  await Promise.all([
    writeModelCosts().then(flushEvlog),
    flushEvlog(),
    shutdownOtel(),
  ])
  await closeDb()
}

process.on("SIGINT", () => {
  void shutdownResources()
})

// ECS sends SIGTERM after the load balancer has drained the task. Without
// the exit, ECS sends SIGKILL after the stop timeout (exit 137).
process.on("SIGTERM", () => {
  void shutdownResources().finally(() => process.exit(0))
})

type ServerSocketData = ConversationWebSocketData | UiProxyWebSocketData

function isWorkspaceChatSocketData(
  data: ServerSocketData,
): data is ConversationWebSocketData {
  return "kind" in data && data.kind === "workspace-chat"
}

export default {
  port: env.PORT,
  hostname: env.LISTEN_HOST,
  idleTimeout: 255,
  fetch: async (request, server) => {
    if (isWorkspaceChatWebSocketRequest(request)) {
      return handleConversationWebSocket(request, server, env)
    }
    return (
      handleWebSocketProxy(request, server, env) || app.fetch(request, server)
    )
  },
  websocket: {
    open(ws) {
      if (isWorkspaceChatSocketData(ws.data)) {
        conversationWebSocketHandlers.open(
          ws as unknown as Parameters<
            typeof conversationWebSocketHandlers.open
          >[0],
        )
        return
      }
      uiProxyWebSocketHandlers.open(
        ws as unknown as Parameters<typeof uiProxyWebSocketHandlers.open>[0],
      )
    },
    message(ws, message) {
      if (isWorkspaceChatSocketData(ws.data)) {
        conversationWebSocketHandlers.message(
          ws as unknown as Parameters<
            typeof conversationWebSocketHandlers.message
          >[0],
          message,
        )
        return
      }
      uiProxyWebSocketHandlers.message(
        ws as unknown as Parameters<typeof uiProxyWebSocketHandlers.message>[0],
        message,
      )
    },
    close(ws, code, reason) {
      if (isWorkspaceChatSocketData(ws.data)) {
        conversationWebSocketHandlers.close(
          ws as unknown as Parameters<
            typeof conversationWebSocketHandlers.close
          >[0],
        )
        return
      }
      uiProxyWebSocketHandlers.close(
        ws as unknown as Parameters<typeof uiProxyWebSocketHandlers.close>[0],
        code,
        reason,
      )
    },
  },
} satisfies Serve.Options<ServerSocketData>
