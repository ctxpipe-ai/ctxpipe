import { lstat, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { join, posix, relative, resolve, sep } from "node:path"

import {
  ignoreNotFound,
  inCheckoutFolder,
  readCheckoutText,
  readContainedDirectory,
  readContainedFile,
  replaceCheckoutFile,
} from "../repositories/paths.js"
import { SKIP_DIRS } from "./detectLanguages.js"

type TypeScriptProject = {
  /** Checkout-relative directory; `""` is the checkout root. */
  dir: string
  config: "tsconfig.json" | "jsconfig.json"
  /** Checkout-relative directories of projects nested under this one. */
  nested: string[]
  /**
   * True when a `.svelte` file is in the directory of the project and not in
   * a nested project. scip-tsrs does not index Svelte, so such a project runs
   * scip-typescript (ADR-077, decision 6).
   */
  svelte: boolean
}

type TypeScriptWorkspace = {
  /** Every project, deepest first, so the checkout root runs last. */
  projects: TypeScriptProject[]
  /** Named `package.json` packages, linked when `monorepo`. */
  packages: Array<{ name: string; dir: string }>
  monorepo: boolean
}

/** Written when the checkout root has no package.json; see prepare below. */
const ROOT_PACKAGE_MARKER = '{"description":"ctxpipe scip-typescript root"}\n'
/** Marks a root node_modules this module created, so a crashed run's is replaced. */
const LINKED_MARKER = ".ctxpipe-scip-links"
const DERIVED_CONFIG = "tsconfig.ctxpipe-scip.json"
const STANDALONE_CONFIG = "tsconfig.ctxpipe-scip-standalone.json"

/**
 * A JSON or JSONC manifest of the checkout, read as hostile data
 * ({@link readCheckoutText}); null when it cannot be read or parsed.
 */
async function readJson(
  checkoutPath: string,
  relativePath: string,
): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(
      stripJsonComments(await readCheckoutText(checkoutPath, relativePath)),
    )
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** tsconfig files are JSONC: drop comments and trailing commas outside strings. */
function stripJsonComments(text: string): string {
  let out = ""
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '"') {
      const start = i
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\") i++
      }
      out += text.slice(start, i + 1)
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
    } else if (char === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2)
      if (i < 0) break
      i++
    } else {
      out += char
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1")
}

/**
 * Every TypeScript project in a checkout: each directory with a
 * `tsconfig.json` (or only a `jsconfig.json`), including the root. Projects
 * run deepest first and a parent excludes its nested projects' directories,
 * so each file is indexed once by its innermost project and a catch-all root
 * config only covers root-level files. Each folder is listed as hostile
 * data (ADR-079, decision 4): a folder that a job replaced with a symlink is
 * not followed.
 */
export async function scanTypeScriptWorkspace(
  checkoutPath: string,
): Promise<TypeScriptWorkspace> {
  const configs = new Map<string, TypeScriptProject["config"]>()
  const packages: TypeScriptWorkspace["packages"] = []
  const svelteDirs = new Set<string>()
  const realCheckout = await realpath(checkoutPath)
  const queue = [""]
  while (queue.length > 0) {
    const dir = queue.shift() as string
    const entries = await readContainedDirectory(
      realCheckout,
      join(realCheckout, dir),
    )
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          queue.push(path)
        }
      } else if (entry.isFile() && entry.name === "tsconfig.json") {
        configs.set(dir, "tsconfig.json")
      } else if (entry.isFile() && entry.name === "jsconfig.json") {
        if (!configs.has(dir)) configs.set(dir, "jsconfig.json")
      } else if (entry.isFile() && entry.name.endsWith(".svelte")) {
        svelteDirs.add(dir)
      } else if (
        entry.isFile() &&
        entry.name === "package.json" &&
        dir !== ""
      ) {
        const manifest = await readJson(checkoutPath, path)
        if (typeof manifest?.name === "string" && manifest.name !== "") {
          packages.push({ name: manifest.name, dir })
        }
      }
    }
  }

  const rootManifest = await readJson(checkoutPath, "package.json")
  // lstat in the contained root folder: a symlink of the repository is not
  // followed out of the checkout.
  const rootFile = (name: string) =>
    inCheckoutFolder(checkoutPath, "", async (dir) =>
      Boolean((await lstat(join(dir, name)).catch(() => null))?.isFile()),
    )
  const monorepo =
    (await rootFile("pnpm-workspace.yaml")) ||
    (await rootFile("lerna.json")) ||
    rootManifest?.workspaces !== undefined
  const dirs = [...configs.keys()]
  const depth = (dir: string) => (dir === "" ? 0 : dir.split("/").length)
  const within = (parent: string, dir: string) =>
    parent === "" || dir === parent || dir.startsWith(`${parent}/`)
  const projects = dirs
    .map((dir) => {
      const nested = dirs.filter((other) => other !== dir && within(dir, other))
      return {
        dir,
        config: configs.get(dir) as TypeScriptProject["config"],
        nested,
        svelte: [...svelteDirs].some(
          (svelteDir) =>
            within(dir, svelteDir) &&
            !nested.some((inner) => within(inner, svelteDir)),
        ),
      }
    })
    .sort((a, b) => depth(b.dir) - depth(a.dir) || a.dir.localeCompare(b.dir))
  return { projects, packages: monorepo ? packages : [], monorepo }
}

/**
 * Put the checkout in shape for the TypeScript indexers (scip-tsrs, and
 * scip-typescript for a Svelte project) without installing
 * anything, and return each project's config path plus the cleanup:
 *
 * - Monorepo packages are symlinked into a root `node_modules`, so configs
 *   that `extends` a sibling package (`@scope/tsconfig/…`) and cross-package
 *   imports resolve. A pre-existing real `node_modules` is left alone.
 * - A root `package.json` is ensured: both indexers name a file's package
 *   after the nearest one and otherwise walk up to `/`, which would put the
 *   absolute checkout path into symbols.
 * - A project with nested projects gets a derived config that extends its
 *   own and also excludes those directories.
 * - `standaloneConfig` writes, on demand, a copy of a project's own config
 *   without `extends`, for bases that only an install would provide
 *   (`@tsconfig/node16/…`): the project keeps its own include, exclude and
 *   compiler options and loses only the base's defaults.
 *
 * Leftovers from a crashed run carry markers and are replaced.
 */
export async function prepareTypeScriptWorkspace(
  checkoutPath: string,
  workspace: TypeScriptWorkspace,
): Promise<{
  configPaths: Map<string, string>
  standaloneConfig: (dir: string) => Promise<string>
  cleanup: () => Promise<void>
}> {
  // Each write, link and removal of the root broker in the checkout is
  // contained (`inCheckoutFolder`): it never follows a symlink of the
  // repository, or one that a job made, out of the checkout.
  const created: string[] = []
  const inFolderOf = <T>(path: string, change: (entry: string) => Promise<T>) =>
    inCheckoutFolder(checkoutPath, posix.dirname(path), (dir) =>
      change(join(dir, posix.basename(path))),
    )
  const cleanup = async () => {
    await Promise.all(
      created.map((path) =>
        inFolderOf(path, (entry) =>
          rm(entry, { recursive: true, force: true }),
        ).catch(ignoreNotFound),
      ),
    )
  }
  try {
    // Use lstat, so a symlink at node_modules is left alone and never used.
    const nodeModulesStat = await inCheckoutFolder(
      checkoutPath,
      "",
      async (dir) => {
        const nodeModules = join(dir, "node_modules")
        const stat = await lstat(nodeModules).catch(() => null)
        if (
          stat?.isDirectory() &&
          (await lstat(join(nodeModules, LINKED_MARKER)).catch(() => null))
        ) {
          await rm(nodeModules, { recursive: true, force: true })
          return null
        }
        return stat
      },
    )
    if (workspace.packages.length > 0 && nodeModulesStat === null) {
      created.push("node_modules")
      await inCheckoutFolder(
        checkoutPath,
        "node_modules",
        (dir) => writeFile(join(dir, LINKED_MARKER), "", { flag: "wx" }),
        { create: true },
      )
      const linked = new Set<string>()
      for (const { name, dir } of workspace.packages) {
        if (
          linked.has(name) ||
          name.split("/").some((part) => part === ".." || part === ".")
        )
          continue
        const link = posix.join("node_modules", name)
        await inCheckoutFolder(
          checkoutPath,
          posix.dirname(link),
          (folder) =>
            symlink(
              join(checkoutPath, dir),
              join(folder, posix.basename(link)),
              "dir",
            ),
          { create: true },
        )
        linked.add(name)
      }
    }

    // Keep a package.json when it is a regular file inside the checkout, at
    // any size. Replace anything else, such as a symlink that ends outside,
    // and the marker of an earlier run.
    const existing = await readContainedFile(
      checkoutPath,
      "package.json",
      "",
      ROOT_PACKAGE_MARKER.length,
    ).catch(() => null)
    const keep =
      existing !== null &&
      ("tooLarge" in existing ||
        existing.toString("utf8") !== ROOT_PACKAGE_MARKER)
    if (!keep) {
      created.push("package.json")
      await replaceCheckoutFile(
        checkoutPath,
        "package.json",
        ROOT_PACKAGE_MARKER,
      )
    }

    const configPaths = new Map<string, string>()
    for (const project of workspace.projects) {
      const projectDir = join(checkoutPath, project.dir)
      const ownConfig = join(projectDir, project.config)
      const { config, narrowed } = await derivedConfig(
        checkoutPath,
        project,
        false,
      )
      if (project.nested.length === 0 && !narrowed) {
        configPaths.set(project.dir, ownConfig)
        continue
      }
      const derived = join(projectDir, DERIVED_CONFIG)
      created.push(posix.join(project.dir, DERIVED_CONFIG))
      await replaceCheckoutFile(
        checkoutPath,
        posix.join(project.dir, DERIVED_CONFIG),
        JSON.stringify(config),
      )
      configPaths.set(project.dir, derived)
    }
    const standaloneConfig = async (dir: string) => {
      const project = workspace.projects.find((entry) => entry.dir === dir)
      if (!project) throw new Error(`Unknown TypeScript project: ${dir}`)
      const path = join(checkoutPath, dir, STANDALONE_CONFIG)
      created.push(posix.join(dir, STANDALONE_CONFIG))
      const { config } = await derivedConfig(checkoutPath, project, true)
      await replaceCheckoutFile(
        checkoutPath,
        posix.join(dir, STANDALONE_CONFIG),
        JSON.stringify(config),
      )
      return path
    }
    return { configPaths, standaloneConfig, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

/**
 * The project's own `files`, `include` and `references`, without entries
 * that resolve outside the checkout. `narrowed` is true when an entry was
 * dropped. Entries inherited through `extends` are not checked.
 */
function entriesInsideCheckout(
  checkoutPath: string,
  projectDir: string,
  own: Record<string, unknown>,
): { entries: Record<string, unknown[]>; narrowed: boolean } {
  const root = resolve(checkoutPath)
  const inside = (path: unknown) => {
    if (typeof path !== "string") return false
    const full = resolve(projectDir, path)
    return full === root || full.startsWith(`${root}${sep}`)
  }
  const entries: Record<string, unknown[]> = {}
  let narrowed = false
  for (const key of ["files", "include", "references"]) {
    const list = own[key]
    if (!Array.isArray(list)) continue
    const kept = list.filter((item) =>
      key === "references"
        ? typeof item === "object" &&
          item !== null &&
          inside((item as { path?: unknown }).path)
        : inside(item),
    )
    if (kept.length !== list.length) narrowed = true
    entries[key] = kept
  }
  return { entries, narrowed }
}

async function derivedConfig(
  checkoutPath: string,
  project: TypeScriptProject,
  standalone: boolean,
): Promise<{ config: Record<string, unknown>; narrowed: boolean }> {
  const projectDir = join(checkoutPath, project.dir)
  const own =
    (await readJson(checkoutPath, posix.join(project.dir, project.config))) ??
    {}
  const { entries, narrowed } = entriesInsideCheckout(
    checkoutPath,
    projectDir,
    own,
  )
  // `exclude` replaces the inherited one, so keep the project's own list.
  // Inherited excludes (via `extends`) and TypeScript's defaults are replaced
  // by the defaults below, which can only add files to the project.
  const ownExclude = Array.isArray(own.exclude)
    ? own.exclude.filter((item): item is string => typeof item === "string")
    : ["node_modules", "bower_components", "jspm_packages"]
  const exclude = [
    ...ownExclude,
    ...project.nested.map((dir) =>
      relative(projectDir, join(checkoutPath, dir)),
    ),
  ]
  // Both indexers apply jsconfig defaults by file name only.
  const jsconfigOptions =
    project.config === "jsconfig.json"
      ? {
          allowJs: true,
          maxNodeModuleJsDepth: 2,
          allowSyntheticDefaultImports: true,
          skipLibCheck: true,
          noEmit: true,
        }
      : undefined
  if (standalone) {
    const { extends: _base, ...rest } = own
    return {
      config: {
        ...rest,
        ...entries,
        exclude,
        compilerOptions: {
          ...jsconfigOptions,
          ...(typeof own.compilerOptions === "object"
            ? own.compilerOptions
            : {}),
        },
      },
      narrowed,
    }
  }
  return {
    config: {
      extends: `./${project.config}`,
      ...entries,
      exclude,
      ...(jsconfigOptions ? { compilerOptions: jsconfigOptions } : {}),
    },
    narrowed,
  }
}
