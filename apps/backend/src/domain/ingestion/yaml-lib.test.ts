import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

import { describe, expect, it } from "vitest"

import {
  readYamlDocuments,
  YAML_ERRORS,
} from "../../../ingest-skills/bin/yaml-lib.mjs"
import { readIngestSkillBundle } from "./skill-bundle.js"

const MIB = 1024 * 1024
const read = (text: string, maxAliases?: number) =>
  readYamlDocuments(text, { maxBytes: MIB, maxAliases })
const error = (name: keyof typeof YAML_ERRORS) => [{ error: YAML_ERRORS[name] }]

describe("readYamlDocuments", () => {
  it("reads block and flow collections, scalars, and more than one document", () => {
    expect(
      read(
        [
          "kind: Component # a comment",
          "tags: [a, 'b c', {d: 1.5}]",
          "text: |",
          "  one",
          "  two",
          "on: true",
          "none: ~",
          "---",
          "- x: 1",
          "  y: folded",
          "    line",
        ].join("\n"),
      ),
    ).toEqual([
      {
        value: {
          kind: "Component",
          tags: ["a", "b c", { d: 1.5 }],
          text: "one\ntwo\n",
          on: true,
          none: null,
        },
      },
      { value: [{ x: 1, y: "folded line" }] },
    ])
    expect(read("")).toEqual([])
  })

  it("keeps the other documents when one has an error, with no text of the file in the error", () => {
    expect(read("a: 1\n---\nb: [secret-text\n---\nc: 3\n")).toEqual([
      { value: { a: 1 } },
      ...error("invalid"),
      { value: { c: 3 } },
    ])
  })

  it.each([
    ["duplicate", "a: 1\na: 2"],
    ["duplicate", "x: {a: 1, 'a': 2}"],
    ["key", "a: {b: 1}\n<<: {c: 2}"],
    ["key", "? [a, b]\n: 1"],
    ["tag", "a: !custom x"],
    ["tag", "a: !!binary aGk="],
    ["tag", "a: !!js/function 'function () {}'"],
    ["tag", "!t a: 1"],
    ["alias", "a: &x 1\nb: *x"],
    ["depth", `${"[".repeat(65)}${"]".repeat(65)}`],
  ] as const)("refuses a document: %s", (name, text) => {
    expect(read(text)).toEqual(error(name))
  })

  it("reads a depth of 64", () => {
    expect(read(`${"[".repeat(64)}${"]".repeat(64)}`)[0]).toHaveProperty(
      "value",
    )
  })

  it("takes aliases up to the limit of the caller, and refuses aliases that multiply", () => {
    expect(read("a: &x {b: 1}\nc: *x", 10)).toEqual([
      { value: { a: { b: 1 }, c: { b: 1 } } },
    ])
    const laughs = Array.from(
      { length: 9 },
      (_, i) =>
        `a${i}: &a${i} [${Array(9)
          .fill(i ? `*a${i - 1}` : "x")
          .join(", ")}]`,
    ).join("\n")
    expect(read(laughs, 100)).toEqual(error("alias"))
    expect(read("a: &a [*a]", 100)).toEqual(error("alias"))
  })

  it("counts the aliases of the whole document", () => {
    const pairs = (n: number) =>
      Array.from({ length: n }, (_, i) => `- &a${i} x\n- *a${i}`).join("\n")
    expect(read(pairs(10), 10)[0]).toHaveProperty("value")
    expect(read(pairs(11), 10)).toEqual(error("alias"))
  })

  it("counts the depth of a value behind an alias", () => {
    const nested = (depth: number, inner: string) =>
      `${"[".repeat(depth)}${inner}${"]".repeat(depth)}`
    const text = (depth: number) =>
      `a: &a ${nested(40, "x")}\nb: ${nested(depth, "*a")}`
    expect(read(text(23), 10)[0]).toHaveProperty("value")
    expect(read(text(24), 10)).toEqual(error("depth"))
  })

  it("gives no date, and a `__proto__` key is data", () => {
    expect(read("%YAML 1.1\n---\nd: 2026-12-29\n")).toEqual([
      { value: { d: "2026-12-29" } },
    ])
    const value = read("__proto__: {polluted: true}")[0]?.value as object
    expect(Object.keys(value)).toEqual(["__proto__"])
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype)
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
  })

  it("refuses a text over the byte limit of the caller", () => {
    expect(readYamlDocuments("a: é", { maxBytes: 4 })).toEqual(error("size"))
    expect(readYamlDocuments("a: é", { maxBytes: 5 })).toEqual([
      { value: { a: "é" } },
    ])
  })

  // The slowest shapes that a probe of 25 shapes found.
  it.each([
    ["deep flow lists", "[".repeat(MIB)],
    ["deep flow maps", "{a: ".repeat(MIB / 4)],
    ["deep block lists", `${"- ".repeat(MIB / 2 - 1)}a`],
    ["many documents", "---\n".repeat(MIB / 4)],
    [
      "many keys",
      Array.from({ length: 100_000 }, (_, i) => `k${i}: 1`).join("\n"),
    ],
    ["a long line", `a: ${"x ".repeat(MIB / 2 - 2)}`],
    ["bad flow text", "[a b: c}".repeat(MIB / 8)],
    ["many commas", ",".repeat(MIB)],
  ])(
    "reads a hostile 1 MiB file in bounded time, with no throw: %s",
    (_name, text) => {
      const start = performance.now()
      expect(Array.isArray(read(text))).toBe(true)
      expect(performance.now() - start).toBeLessThan(25_000)
    },
    30_000,
  )
})

it("runs from the bundle alone, as in the sandbox", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ingest-bundle-"))
  try {
    for (const file of (await readIngestSkillBundle()).files) {
      mkdirSync(dirname(join(dir, file.path)), { recursive: true })
      writeFileSync(join(dir, file.path), file.content)
    }
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const { readYamlDocuments } = await import(process.argv[1]); console.log(JSON.stringify(readYamlDocuments("a: [1]", { maxBytes: 9 })))',
        pathToFileURL(join(dir, "bin/yaml-lib.mjs")).href,
      ],
      { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH } },
    )
    expect(JSON.parse(out)).toEqual([{ value: { a: [1] } }])
  } finally {
    rmSync(dir, { recursive: true })
  }
})
