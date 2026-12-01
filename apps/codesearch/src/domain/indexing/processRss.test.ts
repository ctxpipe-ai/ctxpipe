import { spawn } from "node:child_process"
import { once } from "node:events"

import { expect, it } from "vitest"

import { watchProcessRss } from "./processRss.js"

// The codesearch Vitest suite runs in the Linux image, so `/proc` is real.
// The tests use real time: the watchdog reads a real process, so fake timers
// would only move the 200 ms interval, not the process.

it("stops a process whose resident memory is above the limit", async () => {
  const child = spawn("sleep", ["30"])
  const exited = once(child, "exit")
  const stop = watchProcessRss(child.pid as number, 0, () =>
    child.kill("SIGKILL"),
  )
  try {
    const [, signal] = await exited
    expect(signal).toBe("SIGKILL")
  } finally {
    stop()
    child.kill("SIGKILL")
  }
})

it("does not stop a process below the limit", async () => {
  const child = spawn("sleep", ["30"])
  let over = false
  const stop = watchProcessRss(child.pid as number, 1024, () => {
    over = true
  })
  try {
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(over).toBe(false)
    expect(child.exitCode).toBeNull()
  } finally {
    stop()
    child.kill("SIGKILL")
  }
})
