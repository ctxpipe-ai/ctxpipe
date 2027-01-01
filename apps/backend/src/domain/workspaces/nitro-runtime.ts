import type { SandboxProvider } from "@tanstack/ai-sandbox"

import { PublicError } from "../../lib/public-error.js"
import { log } from "../../observability/logger.js"
import { type AgentVaultAccess, agentVaultAccess } from "./agent-vault.js"
import { type NitroChannel, nitroChannel } from "./nitro-channel.js"
import {
  type NitroTarget,
  nitroSandboxProvider,
  nitroTarget,
  poolTick,
  sweepAgentTasks,
} from "./nitro-sandboxes.js"
import { sandboxCallbackHost } from "./workspace-chat-callback.js"

/** The nitro agent sandboxes of this process (ADR-082). */
type NitroRuntime = {
  target: NitroTarget
  channel: NitroChannel
  vaultAccess: AgentVaultAccess
  /**
   * The provider of the chat sessions. Each command runs as node; a root
   * command uses the channel handle of the session.
   */
  chatProvider: SandboxProvider
  /** The same for the ingest sessions, which have a lower task limit. */
  ingestProvider: SandboxProvider
}

let runtime: Promise<NitroRuntime> | undefined

/**
 * The one nitro runtime of this process: the pool target, the channel (its
 * server listens on port 14330 at the first `open`) and the provider. A
 * missing setting fails the call, and the next call tries again.
 */
export function nitroRuntime(): Promise<NitroRuntime> {
  runtime ??= (async (): Promise<NitroRuntime> => {
    const env = process.env
    const target = nitroTarget()
    const vaultAccess = agentVaultAccess(env)
    if (!vaultAccess)
      throw new PublicError(
        "Nitro agent sandboxes need Agent Vault (AGENT_VAULT_ADDR is not set)",
      )
    const authSecret = env.AUTH_SECRET?.trim()
    if (!authSecret)
      throw new PublicError("Nitro agent sandboxes need AUTH_SECRET")
    const callbackHost = await sandboxCallbackHost(env)
    if (!callbackHost)
      throw new PublicError(
        "Nitro agent sandboxes need SANDBOX_CALLBACK_HOST or SANDBOX_CALLBACK_DNS_SUFFIX: the name of this process on the private network",
      )
    const channel = nitroChannel({ callbackHost, authSecret })
    const sessions = { target, channel, vaultAccess, user: "node" }
    return {
      target,
      channel,
      vaultAccess,
      chatProvider: nitroSandboxProvider({ ...sessions, ingest: false }),
      ingestProvider: nitroSandboxProvider({ ...sessions, ingest: true }),
    }
  })().catch((error: unknown) => {
    runtime = undefined
    throw error
  })
  return runtime
}

/**
 * Starts the pool loop (each second) and the sweep (each minute) of this
 * process when `SANDBOX_PROVIDER` is `nitro`. The backend and the worker
 * call it at their start. When the runtime fails (a missing setting, or a
 * callback host that does not resolve yet), it logs the error and tries
 * again each minute. A run that has not ended skips the next one. The
 * timers do not keep the process alive.
 */
export async function startNitroBroker(): Promise<void> {
  if (process.env.SANDBOX_PROVIDER?.trim() !== "nitro") return
  let started: NitroRuntime
  try {
    started = await nitroRuntime()
  } catch (error) {
    log.error({ step: "agent-sandbox.broker-not-started", error })
    setTimeout(() => void startNitroBroker(), 60_000).unref()
    return
  }
  const { target, channel, vaultAccess } = started
  const every = (ms: number, step: string, run: () => Promise<void>) => {
    let running = false
    setInterval(() => {
      if (running) return
      running = true
      void run()
        .catch((error: unknown) => log.error({ step, error }))
        .finally(() => {
          running = false
        })
    }, ms).unref()
  }
  every(1000, "agent-sandbox.pool-tick-failed", () => poolTick(target))
  every(60_000, "agent-sandbox.sweep-failed", () =>
    sweepAgentTasks(target, { channel, vaultAccess }),
  )
}
