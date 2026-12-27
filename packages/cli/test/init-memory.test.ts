import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const BIN = join(PKG_ROOT, "bin", "ctxpipe.js")

function runInit(cwd: string, args: string[]): string {
  return execFileSync(process.execPath, [BIN, "init", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      CTXPIPE_ORG_SLUG: "",
      CTXPIPE_ORG: "",
    },
  })
}

describe("init --memory (end-to-end)", () => {
  it("writes remote ctxpipe MCP and Markdown memory without ctxpipe-memory MCP", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-init-mem-"))
    runInit(cwd, [
      "--org",
      "acme",
      "--scope",
      "repo",
      "--agents",
      "cursor,claude",
      "--memory",
      "--non-interactive",
    ])

    const cursor = JSON.parse(
      readFileSync(join(cwd, ".cursor", "mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, { command?: string; url?: string }> }
    expect(cursor.mcpServers.ctxpipe?.url).toBe("https://app.ctxpipe.ai/mcp")
    expect(cursor.mcpServers["ctxpipe-memory"]).toBeUndefined()
    expect(existsSync(join(cwd, ".cursor", "hooks.json"))).toBe(true)
    expect(existsSync(join(cwd, ".ai", "memory", "index.md"))).toBe(true)
  })

  it("keeps the MCP server that it writes when it removes the older OpenCode memory instructions", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-init-mem-opencode-"))
    // The OpenCode setup of an older init, with a server that the MCP step
    // replaces.
    mkdirSync(join(cwd, ".opencode"), { recursive: true })
    writeFileSync(
      join(cwd, ".opencode", "memory-capture.md"),
      "## Local memory (ctxpipe)\n\nBefore a non-trivial task, list the rules of this repository with\n`grep '^### ' .ai/memory/lessons-learned.md`, and read each rule whose heading fits the task.\nRead `.agents/rules/ai-memory.md` before you look up a fact in `.ai/memory`, and before you capture,\npromote, or dismiss a memory candidate. It holds the memory instructions.\n",
    )
    writeFileSync(
      join(cwd, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        instructions: [".opencode/memory-capture.md"],
        mcp: { ctxpipe: { type: "remote", url: "https://old.example/mcp" } },
      }),
    )
    runInit(cwd, [
      "--org",
      "acme",
      "--scope",
      "repo",
      "--agents",
      "opencode",
      "--memory",
      "--non-interactive",
    ])
    const config = JSON.parse(
      readFileSync(join(cwd, "opencode.json"), "utf8"),
    ) as { instructions?: unknown; mcp: Record<string, { url?: string }> }
    expect(config.instructions).toBeUndefined()
    expect(config.mcp.ctxpipe?.url).toBe("https://app.ctxpipe.ai/mcp")
    expect(existsSync(join(cwd, ".opencode", "memory-capture.md"))).toBe(false)
  })

  it("creates .ai/memory with a README explaining the canonical store", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-init-mem-"))
    runInit(cwd, [
      "--org",
      "acme",
      "--scope",
      "repo",
      "--agents",
      "cursor",
      "--memory",
      "--non-interactive",
    ])
    const readme = readFileSync(join(cwd, ".ai", "memory", "README.md"), "utf8")
    expect(readme.toLowerCase()).toContain("canonical")
    expect(readme).toContain(".ai/memory")
  })

  it("records orgSlug in .ctxpipe/config.json", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-init-mem-"))
    runInit(cwd, [
      "--org",
      "acme",
      "--scope",
      "repo",
      "--agents",
      "cursor",
      "--memory",
      "--non-interactive",
    ])
    const config = JSON.parse(
      readFileSync(join(cwd, ".ctxpipe", "config.json"), "utf8"),
    ) as { orgSlug?: string; memory?: unknown; mcp?: unknown }
    expect(config.orgSlug).toBe("acme")
    expect(config.memory).toBeUndefined()
    expect(config.mcp).toBeUndefined()
  })

  it("does not touch the memory tree when --no-memory is passed", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-init-nomem-"))
    runInit(cwd, [
      "--org",
      "acme",
      "--scope",
      "repo",
      "--agents",
      "cursor",
      "--no-memory",
      "--non-interactive",
    ])
    expect(existsSync(join(cwd, ".ai", "memory"))).toBe(false)
    const cursor = JSON.parse(
      readFileSync(join(cwd, ".cursor", "mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> }
    expect(cursor.mcpServers.ctxpipe).toBeDefined()
    expect(cursor.mcpServers["ctxpipe-memory"]).toBeUndefined()
  })

  it("preserves an existing .ai/memory/README.md", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-init-existing-"))
    mkdirSync(join(cwd, ".ai", "memory"), { recursive: true })
    writeFileSync(
      join(cwd, ".ai", "memory", "README.md"),
      "# pre-existing\n",
      "utf8",
    )
    runInit(cwd, [
      "--org",
      "acme",
      "--scope",
      "repo",
      "--agents",
      "cursor",
      "--memory",
      "--non-interactive",
    ])
    expect(readFileSync(join(cwd, ".ai", "memory", "README.md"), "utf8")).toBe(
      "# pre-existing\n",
    )
  })

  it("still accepts --yes as a deprecated alias for --non-interactive", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-init-yes-alias-"))
    runInit(cwd, [
      "--org",
      "acme",
      "--scope",
      "repo",
      "--agents",
      "cursor",
      "--memory",
      "--yes",
    ])
    const config = JSON.parse(
      readFileSync(join(cwd, ".ctxpipe", "config.json"), "utf8"),
    ) as { memory?: { enabled: boolean } }
    expect(config.memory).toBeUndefined()
  })
})
