#!/usr/bin/env node
/**
 * The CLI of OrgBench. It makes the Python environment of the runner with
 * `uv` (the packages of requirements.txt, with their hashes), then starts the
 * Python command.
 */
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { RUNNER } from "./twin.ts"

/** The Python command of each CLI command. */
const COMMANDS: Record<string, string[]> = {
  fetch: ["data.py", "fetch"],
  ingest: ["ingest.py"],
  run: ["run.py"],
  report: ["analyze.py"],
  org: ["org.py"],
}

/** Run a program. When it fails, stop with its exit code. */
function run(program: string, args: string[]) {
  const { error, status } = spawnSync(program, args, { stdio: "inherit" })
  if (error) {
    process.stderr.write(
      `${program} did not start (${error.message}).${program === "uv" ? " Install uv: https://docs.astral.sh/uv/" : ""}\n`,
    )
    process.exit(1)
  }
  if (status !== 0) process.exit(status ?? 1)
}

const [name = "", ...args] = process.argv.slice(2)
const command = COMMANDS[name]
if (!command) {
  const help = ["", "help", "--help", "-h"].includes(name)
  process[help ? "stdout" : "stderr"].write(`Usage: orgbench COMMAND

  fetch TWIN...        Download and check the data of a twin, for example flink-v1
                       ("orgbench fetch --help" lists the twins)
  ingest TWIN [--cap-usd USD]
                       Show the cost of the ctxpipe arm's ingest, or do it with that cap
  run --twin TWIN --out DIR [--tasks ID] [--arms tools] [--models sonnet] [--cap-usd 2]
                       Run tasks, and write runs.jsonl and the report to DIR
  report DIR           Write the report of a run folder again
  org STAGE --org ORG  Run OrgBench on your own GitHub org (read YOUR-ORG.md)

"orgbench COMMAND --help" gives each option.
`)
  process.exit(help ? 0 : 1)
}
// The same environment as the smoke check (scripts/checks/evals.mjs).
const venv = join(homedir(), ".cache", "ctxpipe-bench", "venv")
const python = join(venv, "bin", "python")
if (!existsSync(python))
  run("uv", ["venv", "--quiet", "--python", "3.13", venv])
run("uv", [
  "pip",
  "sync",
  "--quiet",
  "--python",
  python,
  "--require-hashes",
  join(RUNNER, "requirements.txt"),
])
const [script = "", ...fixed] = command
run(python, [join(RUNNER, script), ...fixed, ...args])
