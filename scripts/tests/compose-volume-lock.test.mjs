import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

// The volume lock of codesearch is /data/.codesearch-lock (ADR-079, decision
// 2). It works only when each codesearch container on the same volumes sees
// the same file, so /data itself must be a volume, not a folder of the
// container.
test("compose mounts a volume at /data, the folder of the codesearch volume lock", () => {
  const compose = readFileSync(
    new URL("../../docker-compose.yml", import.meta.url),
    "utf8",
  )
  const service = /\n {2}codesearch:\n([\s\S]*?)\n {2}\S/.exec(compose)?.[1]
  assert.ok(service, "docker-compose.yml has no codesearch service")
  assert.match(service, /\n\s+- [\w-]+:\/data\n/)
})
