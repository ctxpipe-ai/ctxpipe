import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll } from "vitest"

// Each test file gets its own temporary home, so that no test writes to the
// private capture inbox, or another file, in the home of the person.
const home = mkdtempSync(join(tmpdir(), "ctxpipe-cli-home-"))
process.env.HOME = home
afterAll(() => rmSync(home, { recursive: true, force: true }))
