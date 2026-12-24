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

test("never changes a data token in another form that Compose reads", () => {
  for (const line of [
    "CODESEARCH_DATA_TOKEN = my-own-value",
    "export CODESEARCH_DATA_TOKEN=my-own-value",
    "CODESEARCH_DATA_TOKEN='my-own-value' # kept",
    "CODESEARCH_DATA_TOKEN=#my-own-value",
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "data-token-"))
    writeFileSync(join(dir, ".env"), `${line}\n`)
    run(dir)
    assert.equal(readFileSync(join(dir, ".env"), "utf8"), `${line}\n`)
  }
})

test("sets one token for an empty value in quotes or with spaces", () => {
  for (const line of [
    'CODESEARCH_DATA_TOKEN=""',
    "CODESEARCH_DATA_TOKEN = ",
    "export CODESEARCH_DATA_TOKEN=''",
    'CODESEARCH_DATA_TOKEN="" # set at the first start',
    "CODESEARCH_DATA_TOKEN='' # set at the first start",
    "CODESEARCH_DATA_TOKEN= # set at the first start",
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "data-token-"))
    writeFileSync(join(dir, ".env"), `${line}\nB=c\n`)
    run(dir)
    assert.match(
      readFileSync(join(dir, ".env"), "utf8"),
      /^CODESEARCH_DATA_TOKEN=[0-9a-f]{32}\nB=c\n$/,
    )
  }
})

test("replaces only the last line for the name when it is empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "data-token-"))
  writeFileSync(
    join(dir, ".env"),
    "CODESEARCH_DATA_TOKEN=older-value\nCODESEARCH_DATA_TOKEN=\n",
  )
  run(dir)
  assert.match(
    readFileSync(join(dir, ".env"), "utf8"),
    /^CODESEARCH_DATA_TOKEN=older-value\nCODESEARCH_DATA_TOKEN=[0-9a-f]{32}\n$/,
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
