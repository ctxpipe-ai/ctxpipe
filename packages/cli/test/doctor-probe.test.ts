import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
