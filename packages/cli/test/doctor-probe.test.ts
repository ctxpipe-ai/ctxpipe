import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const bin = join(pkgRoot, "bin", "ctxpipe.js")

// A PATH with only a stand-in `codex` that never answers, as a broken install
// can do. Each other agent is then missing on any host.
function hungCodex(): string {
  const dir = mkdtempSync(join(tmpdir(), "ctxpipe-hung-agent-"))
  writeFileSync(join(dir, "codex"), "#!/bin/sh\nexec /bin/sleep 60\n", {
    mode: 0o755,
  })
  return dir
}

describe("an agent CLI that does not answer --version", () => {
  it("doctor ends, lists the agent, and says that its probe did not answer", () => {
    const dir = hungCodex()
    try {
      const started = Date.now()
      const out = execFileSync(process.execPath, [bin, "doctor", "--json"], {
        encoding: "utf8",
        cwd: pkgRoot,
        env: { ...process.env, PATH: dir },
        timeout: 30_000,
      })
      expect(Date.now() - started).toBeLessThan(20_000)
      const data = JSON.parse(out) as {
        detectedClients: Record<string, boolean>
        clientNotes?: Record<string, string>
      }
      expect(data.detectedClients.codex).toBe(true)
      expect(data.detectedClients.claude).toBe(false)
      expect(data.clientNotes).toEqual({
        codex: "The --version probe did not answer in 5 s.",
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 40_000)

  it("mcp add shows the agent's command and does not run it", () => {
    const dir = hungCodex()
    const home = mkdtempSync(join(tmpdir(), "ctxpipe-home-"))
    try {
      const out = execFileSync(
        process.execPath,
        [
          bin,
          "mcp",
          "add",
          "--scope",
          "user",
          "--client",
          "codex",
          "--dry-run",
          "--json",
          "--non-interactive",
        ],
        {
          encoding: "utf8",
          cwd: pkgRoot,
          env: { ...process.env, PATH: dir, HOME: home },
          timeout: 30_000,
        },
      )
      expect(JSON.parse(out)).toEqual({
        status: "dry-run",
        operations: ["show Codex MCP add command"],
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  }, 40_000)
})

describe("an agent with no command on the PATH", () => {
  it("doctor lists Cline and GitHub Copilot by their extension folders, and Antigravity by its data folder", () => {
    const home = mkdtempSync(join(tmpdir(), "ctxpipe-ext-home-"))
    const empty = mkdtempSync(join(tmpdir(), "ctxpipe-no-agents-"))
    try {
      // Cline in Cursor, and Copilot Chat in VS Code, as the editors name the
      // folders: `<publisher>.<name>-<version>`, in lower case.
      mkdirSync(
        join(home, ".cursor", "extensions", "saoudrizwan.claude-dev-3.40.1"),
        {
          recursive: true,
        },
      )
      // Antigravity by the data folder of its app.
      mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true })
      mkdirSync(
        join(home, ".vscode", "extensions", "github.copilot-chat-0.31.0"),
        {
          recursive: true,
        },
      )
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: empty, HOME: home }
      delete env.VSCODE_EXTENSIONS
      const out = execFileSync(process.execPath, [bin, "doctor", "--json"], {
        encoding: "utf8",
        cwd: pkgRoot,
        env,
        timeout: 30_000,
      })
      const { detectedClients } = JSON.parse(out) as {
        detectedClients: Record<string, boolean>
      }
      expect(detectedClients.cline).toBe(true)
      expect(detectedClients.vscode).toBe(true)
      expect(detectedClients.antigravity).toBe(true)
      expect(detectedClients.gemini).toBe(false)
      expect(detectedClients.cursor).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
      rmSync(empty, { recursive: true, force: true })
    }
  }, 40_000)
})

describe("the Antigravity extension for VS Code", () => {
  it("doctor lists Antigravity from its extension folder alone", () => {
    const home = mkdtempSync(join(tmpdir(), "ctxpipe-ext-home-"))
    const empty = mkdtempSync(join(tmpdir(), "ctxpipe-no-agents-"))
    try {
      mkdirSync(
        join(home, ".vscode", "extensions", "google.google-antigravity-1.2.0"),
        { recursive: true },
      )
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: empty, HOME: home }
      delete env.VSCODE_EXTENSIONS
      const out = execFileSync(process.execPath, [bin, "doctor", "--json"], {
        encoding: "utf8",
        cwd: pkgRoot,
        env,
        timeout: 30_000,
      })
      const { detectedClients } = JSON.parse(out) as {
        detectedClients: Record<string, boolean>
      }
      expect(detectedClients.antigravity).toBe(true)
      expect(detectedClients.vscode).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
      rmSync(empty, { recursive: true, force: true })
    }
  }, 40_000)
})
