import { spawnSync } from "node:child_process"
import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs"
import { homedir } from "node:os"
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  sep,
} from "node:path"

import { CLIENT_COMMANDS, CLIENT_EXTENSIONS, type Client } from "./constants.js"

/** How long an agent CLI may take to answer `--version`. */
export const PROBE_TIMEOUT_MS = 5_000

const probes = new Map<string, "found" | "missing" | "no-answer">()

/**
 * The result of `COMMAND --version`, once for each command in a process:
 * `found`, `missing`, or `no-answer` when the command ran but did not answer
 * in time. A broken install of an agent CLI can wait forever, so the probe
 * stops it.
 */
export function probeCommand(
  command: string,
): "found" | "missing" | "no-answer" {
  if (!command) return "missing"
  const known = probes.get(command)
  if (known) return known
  const result = spawnSync(command, ["--version"], {
    encoding: "utf8",
    stdio: "ignore",
    timeout: PROBE_TIMEOUT_MS,
    killSignal: "SIGKILL",
  })
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code
  const probe =
    code === "ENOENT"
      ? "missing"
      : code === "ETIMEDOUT"
        ? "no-answer"
        : result.status === 0 || result.status === 1
          ? "found"
          : "missing"
  probes.set(command, probe)
  return probe
}

/** True when the command is installed: it answered, or it ran and did not answer. */
export function commandExists(command: string): boolean {
  return probeCommand(command) !== "missing"
}

/**
 * True when an editor has the agent's extension. An editor keeps each
 * extension in a folder `<publisher>.<name>-<version>` of its extensions
 * folder; `VSCODE_EXTENSIONS` moves that folder of VS Code.
 */
function extensionInstalled(client: Client): boolean {
  const extension = CLIENT_EXTENSIONS[client]
  if (!extension) return false
  const prefix = `${extension.id.toLowerCase()}-`
  const folders = [
    ...extension.editors.map((editor) => join(homedir(), editor, "extensions")),
    ...(process.env.VSCODE_EXTENSIONS ? [process.env.VSCODE_EXTENSIONS] : []),
  ]
  return folders.some((folder) => {
    try {
      return readdirSync(folder).some((name) =>
        name.toLowerCase().startsWith(prefix),
      )
    } catch {
      return false
    }
  })
}

/**
 * True when an agent is installed with no command on the PATH: its editor
 * extension, or the data folder of the Antigravity app, CLI or IDE. The CLI
 * installer puts `agy` in ~/.local/bin, which is often not on the PATH.
 */
export function installedWithoutCommand(client: Client): boolean {
  if (extensionInstalled(client)) return true
  return (
    client === "antigravity" &&
    ["antigravity", "antigravity-cli", "antigravity-ide"].some((folder) =>
      existsSync(join(homedir(), ".gemini", folder)),
    )
  )
}

/** True when the agent is installed: its command, its extension or its folder. */
export function clientInstalled(client: Client): boolean {
  return (
    commandExists(CLIENT_COMMANDS[client]) || installedWithoutCommand(client)
  )
}

/**
 * True when the command answered `--version`, so the CLI can run it. A
 * command that did not answer would hang the CLI.
 */
export function commandAnswers(command: string): boolean {
  return probeCommand(command) === "found"
}

export function openBrowser(url: string): boolean {
  const platform = process.platform
  const command =
    platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open"
  const args = platform === "win32" ? ["/c", "start", "", url] : [url]
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: "ignore",
  })
  return result.status === 0
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * PATH with no folder that a repository can control: no relative folder, no
 * `node_modules` folder (`npx` puts `node_modules/.bin` on PATH), and no
 * folder in the repository of `cwd`. The repository root is the nearest
 * folder that has `.git`, found with no command run (a planted `git` cannot
 * change it). The result can be empty: then no folder is trusted.
 */
export function trustedPath(
  cwd: string,
  path = process.env.PATH ?? "",
): string {
  let root = realpathSync(cwd)
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) {
      root = dir
      break
    }
    if (dirname(dir) === dir) break
  }
  return path
    .split(delimiter)
    .filter((dir) => {
      if (!isAbsolute(dir) || dir.split(sep).includes("node_modules")) {
        return false
      }
      if (!existsSync(dir)) return false
      return !isInside(root, realpathSync(dir))
    })
    .join(delimiter)
}

/** The absolute path of `name` in the trusted PATH of `cwd` (see trustedPath), or null. */
export function trustedCommand(name: string, cwd: string): string | null {
  // An empty PATH entry means the current folder: never look there.
  for (const dir of trustedPath(cwd).split(delimiter).filter(Boolean)) {
    const file = join(dir, name)
    try {
      accessSync(file, constants.X_OK)
      if (statSync(file).isFile()) return file
    } catch {
      // not in this folder
    }
  }
  return null
}

/** True when `path` is `root` or below it. A name such as `..tools` is below it. */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
}

/**
 * True when `path` is not below `root`, or when a part of it below `root` is
 * a symlink (also a symlink to a target in `root`). A write to such a path
 * could change a file that the user did not choose, and a read could copy one.
 */
export function goesThroughSymlink(root: string, path: string): boolean {
  return (
    !isInside(root, path) ||
    realTarget(path) !== join(realpathSync(root), relative(root, path))
  )
}

/** The real path of `path`, also when it does not exist yet (the real path of its nearest existing parent). */
function realTarget(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  if (parent === path) return path
  return join(realTarget(parent), basename(path))
}

/**
 * Drops each repository item whose file is also the file of a home item.
 * When the repository is the home directory, such a file counts as a home
 * file (`memory init`, its repair and `memory doctor` agree on this).
 */
export function withoutHomeFiles<
  T extends { path: string; scope: "repo" | "user" },
>(items: T[]): T[] {
  const homeFiles = new Set(
    items
      .filter(({ scope }) => scope === "user")
      .map(({ path }) => realTarget(path)),
  )
  return items.filter(
    ({ path, scope }) => scope === "user" || !homeFiles.has(realTarget(path)),
  )
}
