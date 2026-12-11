import { spawnSync } from "node:child_process"
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it, vi } from "vitest"

// start.sh makes /run/codesearch, which only root can write: the image lane
// runs this file as root.

vi.setConfig({ testTimeout: 30_000 })

let base = ""

beforeEach(async () => {
  if (process.platform !== "linux" || process.getuid?.() !== 0)
    throw new Error("run this test as root on Linux (the codesearch image)")
  base = await mkdtemp(join(tmpdir(), "codesearch-start-"))
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
  await rm("/run/codesearch", { recursive: true, force: true })
})

/** Runs start.sh with stand-ins for bun and zoekt-webserver. */
async function start(bunScript: string) {
  const bin = join(base, "bin")
  const events = join(base, "events")
  await rm(bin, { recursive: true, force: true })
  await mkdir(bin)
  await writeFile(join(bin, "bun"), `#!/bin/sh\n${bunScript}\n`)
  await writeFile(
    join(bin, "zoekt-webserver"),
    `#!/bin/sh\necho zoekt-webserver >> ${events}\nexec sleep 30\n`,
  )
  await chmod(join(bin, "bun"), 0o755)
  await chmod(join(bin, "zoekt-webserver"), 0o755)
  const run = spawnSync("sh", [join(import.meta.dirname, "..", "start.sh")], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env["PATH"]}`,
      ZOEKT_INDEX_DIR: join(base, "data", "zoekt-index"),
      EVENTS: events,
    },
    timeout: 30_000,
  })
  const lines = await readFile(events, "utf8").then(
    (text) => text.trim().split("\n"),
    () => [] as string[],
  )
  return { status: run.status, events: lines }
}

it("starts zoekt-webserver only after the start steps of codesearch have ended", async () => {
  const run = await start(
    [
      "sleep 1",
      'echo start-steps-done >> "$EVENTS"',
      ": > /run/codesearch/started",
      // The start steps end only after zoekt-webserver started, so no
      // load on the host ends start.sh before its event.
      'until grep -q zoekt-webserver "$EVENTS" 2>/dev/null; do sleep 0.05; done',
    ].join("\n"),
  )
  expect(run).toEqual({
    status: 0,
    events: ["start-steps-done", "zoekt-webserver"],
  })
})

it("never starts zoekt-webserver when the start steps fail", async () => {
  const run = await start(
    ['echo start-failed >> "$EVENTS"', "exit 3"].join("\n"),
  )
  expect(run).toEqual({ status: 3, events: ["start-failed"] })
})
