import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

/*
 * The gold context of the ORACLE arm (`evals/bench/run.py`, `gold_context`),
 * run with python3 on real files. Harbor gives the instruction to the agent
 * as one environment value, and Linux refuses a value above 128 KiB: the
 * ORACLE runs of the v2 set failed on each task with large gold files.
 */

const BENCH = new URL("../../evals/bench/", import.meta.url).pathname

/** The gold context of a task whose gold files are `files` (path to text). */
function goldContext(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "orgbench-oracle-"))
  const corpus = join(dir, "corpus")
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(corpus, path, ".."), { recursive: true })
    writeFileSync(join(corpus, path), text)
  }
  const task = join(dir, "task")
  mkdirSync(task)
  writeFileSync(
    join(task, "task.toml"),
    `[metadata]\ngold_context = ${JSON.stringify(Object.keys(files))}\n`,
  )
  return execFileSync(
    "python3",
    [
      "-c",
      "import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import run; print(run.gold_context(Path(sys.argv[2]), Path(sys.argv[3])), end='')",
      BENCH,
      task,
      corpus,
    ],
    { encoding: "utf8", maxBuffer: 1 << 24 },
  )
}

const lines = (count: number, width: number) =>
  Array.from({ length: count }, (_, index) =>
    `${index}`.padEnd(width, "x"),
  ).join("\n")

describe("the gold context of the ORACLE arm", () => {
  it("keeps each file whole when the files fit", () => {
    const big = lines(800, 99)
    const text = goldContext({
      "repos/zulip/big.py": big,
      "chat/zulip/9/1.md": "small",
    })
    expect(text).toContain(big)
    expect(text).toContain("small")
    expect(text).not.toContain("more lines cut")
  })

  it("stays below the limit of one environment value, keeps each path, and cuts only the large files", () => {
    const text = goldContext({
      "repos/zulip/a.py": lines(2000, 99),
      "repos/zulip/b.py": lines(1500, 99),
      "github/issues/zulip/zulip/1.md": "the issue",
    })
    expect(Buffer.byteLength(text)).toBeLessThan(128 * 1024)
    for (const path of [
      "repos/zulip/a.py",
      "repos/zulip/b.py",
      "github/issues/zulip/zulip/1.md",
    ])
      expect(text).toContain(`<file path="${path}">`)
    expect(text).toContain("the issue")
    expect(text.match(/\[\d+ more lines cut\]/g)).toHaveLength(2)
  })
})
