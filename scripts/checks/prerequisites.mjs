import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

// The named prerequisites of checks (the `prerequisites` of a manifest
// record). Each one makes a thing or verifies it, and fails with the fix when
// it cannot. Usage:
//   prerequisites.mjs <name>...   (pnpm checks:prepare)
// The runner (run.mjs) calls `prepare` for the prerequisites of the checks
// that it runs. Command output goes to stderr: stdout of the runner carries
// only result records.
//
// The code of each prerequisite is in prerequisites/<name>.mjs, and its
// helpers are in prerequisites/shared.mjs. This file does not import them:
// `prepare` starts each one in a process of its own. The listing adds the
// module of each prerequisite of a check, and this file, to the inputs of the
// check (prerequisiteInputs). Thus the key of a check holds the code of its
// own prerequisites, the shared helpers and this file. A change to one
// prerequisite misses only the stored passes of the checks that need it.

// Each entry: `needs`, the other prerequisites that it needs (made first).
// Keep this a small map; it is not a build system.
export const prerequisites = {
  bun: {},
  docker: {},
  cargo: {},
  "bench-smoke": {},
  "ast-grep": {},
  zoekt: {},
  opencode: {},
  "auth-secret": {},
  postgres: {},
  migrations: { needs: ["postgres"] },
  "contract-images": { needs: ["docker"] },
  "visual-container": { needs: ["docker"] },
  "chat-sandbox-image": { needs: ["docker"] },
  chromium: {},
  "storybook-build": {},
  converter: {},
  kingfisher: {},
  "previous-release": {},
  "aws-cdk-build": {},
  "docs-mdx": {},
}

// The names, then each prerequisite that they need, directly or not. The
// manifest lists this closure, so that a selector can see that a check needs
// Docker (for example through the chat sandbox image) and leave it to CI on a
// host where Docker does not answer.
export function withNeeds(names) {
  const out = [...names]
  for (let i = 0; i < out.length; i++)
    for (const need of prerequisites[out[i]]?.needs ?? [])
      if (!out.includes(need)) out.push(need)
  return out
}

// The inputs of a check that has the named prerequisites (with their needs):
// this file, the shared helpers and the module of each one. The key of a
// check holds the import closure of each input, but a selector selects a
// project check only by an input that the change matches. Thus the shared
// helpers are an input of their own.
export const prerequisiteInputs = (names) => [
  "scripts/checks/prerequisites.mjs",
  "scripts/checks/prerequisites/shared.mjs",
  ...names.map((name) => `scripts/checks/prerequisites/${name}.mjs`),
]

// Runs prerequisites/<name>.mjs in a process of its own. Resolves to the
// error message, or to undefined when the prerequisite is ready. The process
// writes one JSON line, and then stays until this process ends (serve in
// prerequisites/shared.mjs). Thus this process does not wait for it. The
// environment variables that the prerequisite set are in the line; this
// process sets them, so that the checks and the next prerequisites see them.
// Not a computed import(): this file is in the import closure of run.mjs, and
// a selector gives no key to a check whose import closure has a computed
// import() (README, Merge gate). Each Vitest and Storybook check would lose
// its key.
const startPrerequisite = (name, env) =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL(`prerequisites/${name}.mjs`, import.meta.url))],
      {
        stdio: ["pipe", "pipe", "inherit"],
        env: { ...process.env, ...env },
      },
    )
    let out = ""
    const end = (error) => {
      child.unref()
      // Bun gives the stdin stream of a child process no unref().
      child.stdin.unref?.()
      child.stdout.destroy()
      resolve(error)
    }
    child.stdout.on("data", (chunk) => {
      out += chunk
      if (!out.includes("\n")) return
      const line = out.slice(0, out.indexOf("\n"))
      try {
        const { error, env } = JSON.parse(line)
        Object.assign(process.env, env)
        end(error)
      } catch {
        end(`The process of ${name} wrote no result: ${line}`)
      }
    })
    child.on("error", (error) => end(error.message))
    child.on("close", (code, signal) =>
      end(
        `The process of ${name} ended (${signal ?? `exit ${code}`}) before its result.`,
      ),
    )
  })

// Makes or verifies the named prerequisites and the ones that they need,
// each once, in order. Returns a map from each name to its error message;
// a name whose prerequisite failed fails too, and is not tried. `env` holds
// more environment variables for the processes of the prerequisites only: the
// runner tells them that it stores the results (CTXPIPE_CHECK_RUN).
export async function prepare(names, env = {}) {
  const failed = new Map()
  const done = new Set()
  const visit = async (name) => {
    if (done.has(name)) return
    done.add(name)
    const entry = prerequisites[name]
    if (!entry) {
      failed.set(name, `Unknown prerequisite ${name}`)
      return
    }
    for (const need of entry.needs ?? []) {
      await visit(need)
      if (failed.has(need)) {
        failed.set(name, `needs ${need}: ${failed.get(need)}`)
        return
      }
    }
    process.stderr.write(`Prerequisite ${name}\n`)
    const error = await startPrerequisite(name, env)
    if (error !== undefined) failed.set(name, error)
  }
  for (const name of [...new Set(names)].sort()) await visit(name)
  return failed
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const names = process.argv.slice(2)
  if (!names.length) {
    process.stderr.write(
      `Usage: prerequisites.mjs <name>...\nNames: ${Object.keys(prerequisites).join(", ")}\n`,
    )
    process.exitCode = 1
  } else {
    const failed = await prepare(names)
    for (const name of names)
      process.stdout.write(
        failed.has(name)
          ? `failed ${name}: ${failed.get(name)}\n`
          : `ready ${name}\n`,
      )
    // The process of a prerequisite ends when this process ends, so exit
    // once stdout has the lines.
    process.stdout.write("", () => process.exit(failed.size ? 1 : 0))
  }
}
