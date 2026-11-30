/**
 * The command line and the run config of the Python SCIP indexer,
 * `pyrefly check --report-scip` (ADR-078 decisions 2 and 3). codesearch and
 * the accuracy harness both call `preparePyreflyRun`, so both run pyrefly
 * the same way. This module uses only Node APIs, so that the harness can
 * run it on a host.
 */
import { lstat, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"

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
 * - The search path is the checkout only, with no site-packages path and no
 *   search path heuristics, so no import resolves to a file outside the
 *   checkout.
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
  // pyright's rule for a `src/` layout: `<checkout>/src` comes first, so
  // that a module under it has one name, its import name (`pkg.mod`). With
  // the checkout first, the definitions get `src.pkg.mod` and the
  // references `pkg.mod`. A `src` with an `__init__.py` (or `.pyi`) is a
  // package that the code imports as `src.x`, so it is not a root then. A
  // symlink does not count, so the search path stays inside the checkout.
  const srcPath = join(checkout, "src")
  const srcRoot =
    (await isDirectory(srcPath)) &&
    !(await exists(join(srcPath, "__init__.py"))) &&
    !(await exists(join(srcPath, "__init__.pyi")))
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
    "search-path": srcRoot ? [srcPath, checkout] : [checkout],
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
