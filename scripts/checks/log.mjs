import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))
let directory = join(root, ".ci-results", "checks")

// The folder of the logs: .ci-results/checks, or the folder that
// `run.mjs --logs` gives.
export const logDirectory = () => directory

export function setLogDirectory(path) {
  directory = path
}

// The runner writes the output of each group of checks to its own log in
// the log folder, because stdout carries only result records. Returns the
// absolute path and the path for the `log` of a record: repo-relative in the
// checkout, else absolute (a --logs folder outside the checkout).
export function logFile(name) {
  mkdirSync(directory, { recursive: true })
  const path = join(directory, `${name}.log`)
  writeFileSync(path, "")
  const inRepo = relative(root, path)
  return { path, relative: inRepo.startsWith("..") ? path : inRepo }
}

// Writes the command line to the log, and returns a file descriptor that
// appends to it, for the output of the command.
const openLog = (log, command, args) => {
  writeFileSync(log, `$ ${command} ${args.join(" ")}\n`, { flag: "a" })
  return openSync(log, "a")
}

const timeLimit = (timeout) =>
  `it did not end within its time limit of ${timeout / 1000} seconds`

// The number of checks that a runner runs at the same time: the CPUs of one
// host slot (VITEST_MAX_WORKERS, which factory check sets), else 1, as in CI.
export const hostWorkers = () =>
  Math.max(Number.parseInt(process.env.VITEST_MAX_WORKERS ?? "", 10) || 1, 1)

let running = 0
const waiting = []

// Runs `task` when one of the `hostWorkers()` slots of this runner is free.
// All families of a run share the slots (run.mjs), so a run starts no more
// checks, Vitest shards or container runs at a time than its host slot has
// CPUs. Without a host cap, the tasks run one at a time, in the order of the
// calls.
export async function withSlot(task) {
  if (running < hostWorkers()) running++
  else await new Promise((resolve) => waiting.push(resolve))
  try {
    return await task()
  } finally {
    // A waiting task takes the slot over; else the slot is free.
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

// Runs a command with its output in the log, while the caller continues: the
// runner runs check families and the shards of a serial lane at the same time
// (run.mjs, lanes.mjs), so a runner waits in no blocking call (except the
// OrgBench smoke tier, which run.mjs runs alone). Returns a
// promise of { status, signal, error }, as spawnSync gives them. When the
// command passes its `timeout`, the error message names the time limit.
export function loggedAsync(log, command, args, options = {}) {
  const fd = openLog(log, command, args)
  const { timeout, ...rest } = options
  return new Promise((resolve) => {
    let error
    const child = spawn(command, args, { stdio: ["ignore", fd, fd], ...rest })
    const timer =
      timeout &&
      setTimeout(() => {
        error = new Error(timeLimit(timeout))
        child.kill("SIGTERM")
      }, timeout)
    child.on("error", (cause) => {
      error ??= cause
    })
    child.on("close", (status, signal) => {
      clearTimeout(timer)
      closeSync(fd)
      resolve({ status, signal, error })
    })
  })
}
