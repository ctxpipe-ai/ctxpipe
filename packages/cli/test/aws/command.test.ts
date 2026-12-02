import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const bin = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../bin/ctxpipe.js",
)

function run(args: string[]) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" })
}

describe("ctxpipe aws", () => {
  it("gives exit code 3 and one JSON object for an unknown option", () => {
    const result = run(["aws", "--bogus", "--json"])
    expect(result.status).toBe(3)
    expect(JSON.parse(result.stdout)).toMatchObject({
      command: "aws",
      exitCode: 3,
      checks: [],
    })
  })

  it("is named in the first lines of the top help", () => {
    const result = run(["--help"])
    expect(result.status).toBe(0)
    expect(result.stdout.split("\n").slice(0, 5).join("\n")).toContain(
      "ctxpipe@latest aws",
    )
  })
})
