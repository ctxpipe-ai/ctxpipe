import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const bin = join(pkgRoot, "bin", "ctxpipe.js")

describe("ctxpipe doctor with an agent CLI that does not answer --version", () => {
  it("ends, lists the agent, and says that its probe did not answer", () => {
    // A stand-in `codex` that never answers, as a broken install can do. The
    // PATH holds only it, so each other agent is missing on any host.
    const dir = mkdtempSync(join(tmpdir(), "ctxpipe-hung-agent-"))
    try {
      writeFileSync(join(dir, "codex"), "#!/bin/sh\nexec /bin/sleep 60\n", {
        mode: 0o755,
      })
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
})
