import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { describe, expect, it } from "vitest"

import { OPENCODE_PLUGIN } from "../../src/memory/hooks.js"

type ShellCall = { command: string; input: string; cwd?: string }
type Hooks = {
  "chat.message": (
    input: { sessionID: string },
    output: { parts: Array<{ type: string; text?: string }> },
  ) => Promise<void>
}

/** Stand-in for Bun's `$`: records the command and piped stdin, returns `stdout`. */
function fakeShell(stdout: string): {
  $: unknown
  calls: Array<Promise<ShellCall>>
} {
  const calls: Array<Promise<ShellCall>> = []
  const $ = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const command = strings.reduce(
      (acc, s, i) =>
        acc +
        s +
        (i < values.length && typeof values[i] === "string" ? values[i] : ""),
      "",
    )
    const stdin = values.find((v) => v instanceof Response) as Response
    let cwd: string | undefined
    calls.push(stdin.text().then((input) => ({ command, input, cwd })))
    const chain = {
      cwd: (dir: string) => {
        cwd = dir
        return chain
      },
      quiet: () => chain,
      nothrow: () => chain,
      text: async () => stdout,
    }
    return chain
  }
  return { $, calls }
}

async function loadPlugin(stdout: string) {
  const dir = mkdtempSync(join(tmpdir(), "ctxpipe-opencode-plugin-"))
  const file = join(dir, "ctxpipe-memory.mjs")
  writeFileSync(file, OPENCODE_PLUGIN)
  const mod = (await import(pathToFileURL(file).href)) as {
    CtxpipeMemory: (ctx: unknown) => Promise<Hooks>
  }
  const shell = fakeShell(stdout)
  // A session started in a subfolder: `directory` is that folder, `worktree` the root.
  const hooks = await mod.CtxpipeMemory({
    $: shell.$,
    directory: "/repo/packages/app",
    worktree: "/repo",
  })
  return { hooks, calls: shell.calls }
}

describe("OpenCode memory capture plugin", () => {
  it("observes user prompts", async () => {
    const { hooks, calls } = await loadPlugin("{}")
    await hooks["chat.message"](
      { sessionID: "ses_1" },
      { parts: [{ type: "text", text: "From now on always use pnpm" }] },
    )
    const [call] = await Promise.all(calls)
    expect(call?.command).toContain(
      "memory capture observe --host opencode --event UserPromptSubmit",
    )
    // From the root, so a capture script path of the repository resolves.
    expect(call?.cwd).toBe("/repo")
    expect(JSON.parse(call?.input ?? "{}")).toMatchObject({
      cwd: "/repo/packages/app",
      prompt: "From now on always use pnpm",
      session_id: "ses_1",
    })
  })

  it("adds nothing to the session when a turn ends", async () => {
    const { hooks } = await loadPlugin("{}")
    expect(Object.keys(hooks)).toEqual(["chat.message"])
  })
})
