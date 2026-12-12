import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"

import { OPENCODE_PLUGIN } from "../../src/memory/hooks.js"

type PromptEvent = { sessionID: string; prompt: { text: string } }
/** The parts of the OpenCode 2.x plugin context that the plugin reads. */
type SetupContext = {
  location: { directory: string; project: { directory: string } }
  session: {
    hook: (name: string, fn: (event: PromptEvent) => void) => Promise<void>
  }
}
type ChatMessage = (
  input: { sessionID: string },
  output: { parts: Array<{ type: string; text?: string }> },
) => Promise<void>
type Plugin = {
  id: string
  setup: (ctx: SetupContext) => Promise<void>
  server: (input: {
    directory: string
    worktree: string
  }) => Promise<Record<string, ChatMessage>>
}

/**
 * The plugin as `memory init` writes it, and a fake `npx` on the PATH that
 * records where it ran, its arguments and its stdin.
 */
async function loadPlugin() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ctxpipe-opencode-")))
  const bin = join(root, "bin")
  mkdirSync(bin)
  const log = join(root, "npx.log")
  writeFileSync(
    join(bin, "npx"),
    `#!/bin/sh\n{ pwd; echo "$*"; cat; } > "${log}.tmp" && mv "${log}.tmp" "${log}"\n`,
  )
  chmodSync(join(bin, "npx"), 0o755)
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`)
  const file = join(root, "ctxpipe-memory.mjs")
  writeFileSync(file, OPENCODE_PLUGIN)
  const mod = (await import(pathToFileURL(file).href)) as { default: Plugin }
  // A session that started in a subfolder of the project.
  const project = join(root, "repo")
  mkdirSync(join(project, "packages", "app"), { recursive: true })
  return { plugin: mod.default, log, project }
}

/** The run of the fake `npx`: its folder, its arguments and its stdin. */
async function npxRun(log: string) {
  // The plugin starts a real process, so the test waits for its log.
  for (let i = 0; i < 100 && !existsSync(log); i += 1) {
    await new Promise((r) => setTimeout(r, 50))
  }
  if (!existsSync(log)) throw new Error("the fake npx did not run")
  const [cwd, args, ...stdin] = readFileSync(log, "utf8").split("\n")
  return { cwd, args, input: JSON.parse(stdin.join("\n")) as unknown }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("OpenCode memory capture plugin", () => {
  it("observes each prompt of the person through the prompt hook of OpenCode 2.x", async () => {
    const { plugin, log, project } = await loadPlugin()
    const hooks = new Map<string, (event: PromptEvent) => void>()
    await plugin.setup({
      location: {
        directory: join(project, "packages", "app"),
        project: { directory: project },
      },
      session: {
        hook: async (name: string, fn: (event: PromptEvent) => void) => {
          hooks.set(name, fn)
        },
      },
    })
    // Only the prompt hook: nothing runs at the end of a turn.
    expect([...hooks.keys()]).toEqual(["prompt"])
    hooks.get("prompt")?.({
      sessionID: "ses_1",
      prompt: { text: "From now on always use pnpm" },
    })
    const run = await npxRun(log)
    expect(run.args).toBe(
      "-y ctxpipe memory capture observe --host opencode --event UserPromptSubmit",
    )
    // From the project root, so a capture script path of the repository resolves.
    expect(run.cwd).toBe(project)
    expect(run.input).toEqual({
      cwd: join(project, "packages", "app"),
      prompt: "From now on always use pnpm",
      session_id: "ses_1",
    })
  })

  it("observes each prompt of the person through chat.message on OpenCode 1.x", async () => {
    const { plugin, log, project } = await loadPlugin()
    const hooks = await plugin.server({
      directory: join(project, "packages", "app"),
      worktree: project,
    })
    expect(Object.keys(hooks)).toEqual(["chat.message"])
    await hooks["chat.message"]?.(
      { sessionID: "ses_2" },
      {
        parts: [
          { type: "text", text: "We never deploy on Fridays." },
          { type: "file" },
        ],
      },
    )
    const run = await npxRun(log)
    expect(run.cwd).toBe(project)
    expect(run.input).toEqual({
      cwd: join(project, "packages", "app"),
      prompt: "We never deploy on Fridays.",
      session_id: "ses_2",
    })
  })
})
