import { randomBytes } from "node:crypto"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"

import { startOpencodeServerInSandbox } from "@tanstack/ai-opencode"
import { describe, expect, it } from "vitest"

import type { ChannelSend } from "./nitro-channel.js"
import { nitroSessionHandle } from "./nitro-session-handle.js"

/*
 * A nitro handle gives the caller all the output of a command that it reads,
 * and stops the command when it holds 64 MiB that the caller did not read.
 * The OpenCode adapter reads the stdout and stderr of `opencode serve` for
 * the life of the server and keeps none of it after the start: the sandbox
 * decides how much the server writes. The channel here is a stand-in for the
 * transport only.
 */

setFlagsFromString("--expose-gc")
const gc = runInNewContext("gc") as () => void

describe("opencode serve on a nitro handle", () => {
  it("does not keep the stderr of a running server in backend memory", async () => {
    const mib = 1024 * 1024
    let drained: () => void = () => undefined
    const stderrSent = new Promise<void>((resolve) => (drained = resolve))
    const send: ChannelSend = async (_session, command, onEvent, signal) => {
      if (command.type !== "exec") return
      onEvent({ id: command.id, type: "started", pid: 7 })
      onEvent({
        id: command.id,
        type: "stdout",
        data: Buffer.from("opencode server listening on :4096\n").toString(
          "base64",
        ),
      })
      // 256 MiB of stderr in distinct 1 MiB events, while the server runs.
      for (let n = 0; n < 256; n += 1) {
        onEvent({
          id: command.id,
          type: "stderr",
          data: randomBytes(mib * 0.75).toString("base64"),
        })
        await new Promise((resolve) => setImmediate(resolve))
      }
      drained()
      await new Promise((resolve) => signal?.addEventListener("abort", resolve))
    }
    const handle = nitroSessionHandle({
      sessionId: randomBytes(16).toString("hex"),
      send,
      close: async () => undefined,
    })
    gc()
    const before = process.memoryUsage().heapUsed
    const server = await startOpencodeServerInSandbox(handle, {
      port: 4096,
      cwd: "/workspace",
    })
    await stderrSent
    await new Promise((resolve) => setImmediate(resolve))
    gc()
    const kept = process.memoryUsage().heapUsed - before
    await server.dispose()
    expect(kept).toBeLessThan(1 * mib)
  }, 60_000)

  it("does not stop a server that writes more than the unread-output limit after ready", async () => {
    const mib = 1024 * 1024
    let sent: (aborted: boolean) => void = () => undefined
    const stdoutSent = new Promise<boolean>((resolve) => (sent = resolve))
    const send: ChannelSend = async (_session, command, onEvent, signal) => {
      if (command.type !== "exec") return
      onEvent({ id: command.id, type: "started", pid: 7 })
      // The ready line comes in two reads, split inside the marker.
      for (const part of ["opencode server lis", "tening on :4096\n"]) {
        onEvent({
          id: command.id,
          type: "stdout",
          data: Buffer.from(part).toString("base64"),
        })
        await new Promise((resolve) => setImmediate(resolve))
      }
      // 96 MiB of stdout after ready: above the 64 MiB that the nitro
      // handle holds for a caller that does not read.
      for (let n = 0; n < 96 && !signal?.aborted; n += 1) {
        onEvent({
          id: command.id,
          type: "stdout",
          data: randomBytes(mib * 0.75).toString("base64"),
        })
        await new Promise((resolve) => setImmediate(resolve))
      }
      sent(signal?.aborted ?? false)
      await new Promise((resolve) => signal?.addEventListener("abort", resolve))
    }
    const handle = nitroSessionHandle({
      sessionId: randomBytes(16).toString("hex"),
      send,
      close: async () => undefined,
    })
    const server = await startOpencodeServerInSandbox(handle, {
      port: 4096,
      cwd: "/workspace",
    })
    const stopped = await stdoutSent
    await server.dispose()
    expect(stopped).toBe(false)
  }, 60_000)
})
