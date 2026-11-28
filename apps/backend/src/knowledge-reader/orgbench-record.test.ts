import { execFileSync } from "node:child_process"
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

/*
 * The recorder of OrgBench (`evals/bench/record.py`), run with python3. The
 * agent container can write the verifier folder of its trial, so the host
 * reads a JSON file of that folder never through a link.
 */

const BENCH = new URL("../../evals/bench/", import.meta.url).pathname

const readTrialJson = (path: string) =>
  JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        "import json, sys; sys.path.insert(0, sys.argv[1]); import record; print(json.dumps(record.read_trial_json(sys.argv[2])))",
        BENCH,
        path,
      ],
      { encoding: "utf8" },
    ),
  )

describe("the recorder", () => {
  it("reads facts.json of a trial, and nothing through a link or a FIFO", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgbench-record-"))
    writeFileSync(
      join(dir, "facts.json"),
      JSON.stringify({ needsPanel: true, answer: "It is so." }),
    )
    writeFileSync(join(dir, "host.json"), JSON.stringify({ secret: "host" }))
    symlinkSync(join(dir, "host.json"), join(dir, "linked.json"))
    // A FIFO would block a read: the recorder skips it.
    execFileSync("mkfifo", [join(dir, "fifo.json")])

    expect(readTrialJson(join(dir, "facts.json"))).toEqual({
      needsPanel: true,
      answer: "It is so.",
    })
    expect(readTrialJson(join(dir, "linked.json"))).toEqual({})
    expect(readTrialJson(join(dir, "missing.json"))).toEqual({})
    expect(readTrialJson(join(dir, "fifo.json"))).toEqual({})
  })
})
