import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import { vi } from "vitest"

/**
 * Stub the environment of a test of the cues: a PATH with no host CLI, so a
 * Claude Code or Codex prompt goes to the cues and not to the judge
 * (ADR-024), also on a host that has `claude` or `codex`; and a new home
 * folder, so the private inbox of capture is not the person's.
 */
export function stubCueEnv(): void {
  const dirs = (process.env.PATH ?? "").split(delimiter)
  vi.stubEnv(
    "PATH",
    dirs
      .filter(
        (dir) =>
          !existsSync(join(dir, "claude")) && !existsSync(join(dir, "codex")),
      )
      .join(delimiter),
  )
  vi.stubEnv("HOME", mkdtempSync(join(tmpdir(), "ctxpipe-capture-home-")))
}
