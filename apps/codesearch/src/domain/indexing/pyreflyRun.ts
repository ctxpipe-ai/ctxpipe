/**
 * The command line and the run config of the Python SCIP indexer,
 * `pyrefly check --report-scip` (ADR-078 decisions 2 and 3). codesearch and
 * the accuracy harness both call `preparePyreflyRun`, so both run pyrefly
 * the same way. This module uses only Node APIs, so that the harness can
 * run it on a host.
 */
import { lstat, readdir, realpath, writeFile } from "node:fs/promises"
import { join, relative, sep } from "node:path"

/**
 * The Python version of the analysis. It sets the version in the standard
 * library symbols (`python-stdlib 3.11`). It is the version that
 * scip-python 0.6.8 wrote: its bundled pyright uses 3.11, also with the
 * Python 3.13 of the codesearch image. Change it only in a pull request that
 * runs the accuracy harness, as for a pin change. A change of the base image
 * does not change it.
 */
export const PYREFLY_PYTHON_VERSION = "3.11"

/** Escape the glob characters of a path, as `glob::Pattern::escape` does. */
function escapeGlob(path: string): string {
  return path.replace(/[?*[\]]/g, (character) => `[${character}]`)
}

/**
 * Write the run config of one pyrefly run to `<runDir>/pyrefly.toml`, and
 * return the argv of the run. Run it with the checkout as the working
 * directory: pyrefly makes the document paths relative to it.
 *
 * - The config is the only config that pyrefly reads, so a config of the
 *   checkout cannot name an interpreter, a discovery command, a build-system
 *   command or a script command.
 * - `--skip-interpreter-query` with `--python-version`: no interpreter runs.
 * - The search path is the import roots in the checkout (`importRoots`) and
 *   the checkout, with no site-packages path and no search path heuristics,
 *   so no import resolves to a file outside the checkout.
 * - The preset `off` silences all type errors, so exit 0 means success.
 */
export async function preparePyreflyRun(input: {
  checkoutPath: string
  shardPath: string
  runDir: string
  threads: number
  /** The pyrefly binary; default `pyrefly` from `PATH`. */
  pyrefly?: string
}): Promise<string[]> {
  // pyrefly matches the includes against real paths.
  const checkout = await realpath(input.checkoutPath)
  const root = escapeGlob(checkout)
  // The excludes that pyrefly applies by default: its required excludes,
  // and each hidden file or directory. pyrefly anchors the hidden-directory
  // filter at the folder of the config, which is outside the checkout. Then
  // a hidden folder above the checkout (for example `.data` in host
  // development) would exclude all files. Thus the run config turns that
  // heuristic off, and gives the same excludes with the checkout as their
  // root.
  const excludes = [
    "**/node_modules",
    "**/__pycache__",
    "**/venv/**",
    "**/.[!/.]*",
  ]
  const config = {
    "project-includes": [root],
    "project-excludes": excludes.map((glob) => `${root}/${glob}`),
    "disable-project-excludes-heuristics": true,
    "search-path": [...(await importRoots(checkout)), checkout],
    "site-package-path": [],
    "disable-search-path-heuristics": true,
    preset: "off",
  }
  const configPath = join(input.runDir, "pyrefly.toml")
  await writeFile(configPath, toToml(config))
  return [
    input.pyrefly ?? "pyrefly",
    "check",
    "--config",
    configPath,
    "--report-scip",
    input.shardPath,
    "--skip-interpreter-query",
    "--python-version",
    PYREFLY_PYTHON_VERSION,
    "--threads",
    String(input.threads),
    "--output-format",
    "omit-errors",
    "--progress-bar",
    "no",
  ]
}

/**
 * The import roots that pyright finds in the checkout, deepest first (then
 * by path), without the checkout itself:
 *
 * - a project folder: a folder with `setup.py`, `setup.cfg` or
 *   `pyproject.toml` that is not a package (no `__init__.py` or
 *   `__init__.pyi`). A repository with several packages, each in its own
 *   folder, imports them by their names (`zulip_bots.lib`);
 * - the `src` folder of a project folder or of the checkout, when it is not
 *   a package.
 *
 * A root comes before the folders above it, so that a module has one name,
 * its import name (`pkg.mod`). With the checkout first, the definitions get
 * `src.pkg.mod` and the references `pkg.mod`. The walk skips the excluded
 * folders of the run config and does not follow symlinks, so each root is
 * inside the checkout. It reads at most 4 levels below the checkout, so that
 * a large repository stays cheap; project folders are near the top.
 */
async function importRoots(checkout: string): Promise<string[]> {
  const isPackage = async (dir: string) =>
    (await exists(join(dir, "__init__.py"))) ||
    (await exists(join(dir, "__init__.pyi")))
  const srcRoot = async (dir: string) => {
    const src = join(dir, "src")
    return (await isDirectory(src)) && !(await isPackage(src)) ? [src] : []
  }
  const roots = new Set(await srcRoot(checkout))
  const pending: Array<[string, number]> = [[checkout, 0]]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [dir, depth] = next
    if (depth === 4) continue
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      // A Dirent of a symlink is not a directory.
      if (!entry.isDirectory()) continue
      if (/^(\.|node_modules$|__pycache__$|venv$)/.test(entry.name)) continue
      const path = join(dir, entry.name)
      pending.push([path, depth + 1])
      const metadata = await Promise.all(
        ["setup.py", "setup.cfg", "pyproject.toml"].map((name) =>
          exists(join(path, name)),
        ),
      )
      if (metadata.some(Boolean) && !(await isPackage(path))) {
        roots.add(path)
        for (const src of await srcRoot(path)) roots.add(src)
      }
    }
  }
  const depth = (path: string) => relative(checkout, path).split(sep).length
  return [...roots].sort(
    (a, b) => depth(b) - depth(a) || (a < b ? -1 : a > b ? 1 : 0),
  )
}

/** True for a directory; false for a symlink, another file, or nothing. */
async function isDirectory(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined))?.isDirectory() ?? false
}

/** True when the path exists, also as a symlink. */
async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined)) !== undefined
}

/**
 * A flat TOML table. A JSON string is a valid TOML basic string, and a JSON
 * array of strings is a valid TOML array.
 */
function toToml(table: Record<string, string | boolean | string[]>): string {
  return Object.entries(table)
    .map(([key, value]) => `${key} = ${JSON.stringify(value)}\n`)
    .join("")
}
