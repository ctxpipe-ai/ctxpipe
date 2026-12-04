import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(
  new URL("../ensure-codesearch-data-token.mjs", import.meta.url),
)
const run = (dir) => execFileSync(process.execPath, [script], { cwd: dir })
const tokens = (dir) =>
  [
    ...readFileSync(join(dir, ".env"), "utf8").matchAll(
      /^CODESEARCH_DATA_TOKEN=(.*)$/gm,
    ),
  ].map(([, value]) => value)

test("writes one random data token into a new .env, and keeps it at the next run", () => {
  const dir = mkdtempSync(join(tmpdir(), "data-token-"))
  run(dir)
  const [first] = tokens(dir)
  assert.match(first ?? "", /^[0-9a-f]{32}$/)
  run(dir)
  assert.deepEqual(tokens(dir), [first])
})

test("adds the token to an .env that has none, and keeps each other line", () => {
  const dir = mkdtempSync(join(tmpdir(), "data-token-"))
  writeFileSync(
    join(dir, ".env"),
    "AUTH_SECRET=x\n# CODESEARCH_DATA_TOKEN=\nA=b",
  )
  run(dir)
  const text = readFileSync(join(dir, ".env"), "utf8")
  assert.match(text, /^AUTH_SECRET=x\n# CODESEARCH_DATA_TOKEN=\nA=b\n/)
  assert.equal(tokens(dir).length, 1)
})

test("never changes a data token that the .env has", () => {
  const dir = mkdtempSync(join(tmpdir(), "data-token-"))
  writeFileSync(join(dir, ".env"), "CODESEARCH_DATA_TOKEN=my-own-value\n")
  run(dir)
  assert.equal(
    readFileSync(join(dir, ".env"), "utf8"),
    "CODESEARCH_DATA_TOKEN=my-own-value\n",
  )
})

test("sets a token for an empty value", () => {
  const dir = mkdtempSync(join(tmpdir(), "data-token-"))
  writeFileSync(join(dir, ".env"), "CODESEARCH_DATA_TOKEN=\nB=c\n")
  run(dir)
  assert.deepEqual(tokens(dir).length, 1)
  assert.match(tokens(dir)[0] ?? "", /^[0-9a-f]{32}$/)
  assert.match(readFileSync(join(dir, ".env"), "utf8"), /\nB=c\n/)
})
