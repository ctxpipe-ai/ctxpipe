import { readdir, readFile } from "node:fs/promises"
import { join, posix } from "node:path"

import { parse } from "smol-toml"
import { z } from "zod"

import { SKIP_DIRS } from "./detectLanguages.js"

const manifestSchema = z.object({
  package: z.object({}).loose().optional(),
  workspace: z
    .object({
      members: z.array(z.string()).optional(),
      exclude: z.array(z.string()).optional(),
    })
    .loose()
    .optional(),
})

type Workspace = { dir: string; members: string[]; exclude: string[] }

/**
 * The checkout-relative directories (`""` is the checkout root) that
 * rust-analyzer must index one by one, and the manifests that do not parse.
 *
 * A root is each `Cargo.toml` with `[workspace]`, and each package that is
 * not in a workspace. As in Cargo, the workspace of a package is the nearest
 * workspace above it that does not exclude it. Cargo loads a package in a
 * workspace only as a member of that workspace: its run indexes the package,
 * or Cargo fails ("current package believes it's in a workspace when it's
 * not"). So the `members` globs do not change the roots. Build output,
 * vendored folders and hidden folders are skipped.
 */
export async function findCargoRoots(
  checkoutPath: string,
): Promise<{ roots: string[]; unreadable: string[] }> {
  const workspaces: Workspace[] = []
  const packages: string[] = []
  const unreadable: string[] = []
  const queue = [""]
  while (queue.length > 0) {
    const dir = queue.shift() as string
    const entries = await readdir(join(checkoutPath, dir), {
      withFileTypes: true,
    })
    for (const entry of entries) {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          queue.push(path)
        }
      } else if (entry.isFile() && entry.name === "Cargo.toml") {
        const manifest = await readManifest(join(checkoutPath, path))
        if (!manifest) {
          unreadable.push(dir)
        } else if (manifest.workspace) {
          workspaces.push({
            dir,
            members: (manifest.workspace.members ?? []).map(normalize),
            exclude: (manifest.workspace.exclude ?? []).map(normalize),
          })
        } else if (manifest.package) {
          packages.push(dir)
        }
      }
    }
  }

  // A manifest in a workspace that does not exclude it is that workspace's
  // matter: Cargo ignores it, or the workspace's own run fails.
  const inWorkspace = (dir: string) =>
    workspaces.some((workspace) => {
      const prefix = workspace.dir === "" ? "" : `${workspace.dir}/`
      return (
        dir.startsWith(prefix) && !excludes(workspace, dir.slice(prefix.length))
      )
    })
  return {
    roots: [
      ...workspaces.map(({ dir }) => dir),
      ...packages.filter((dir) => !inWorkspace(dir)),
    ].sort(),
    unreadable: unreadable.filter((dir) => !inWorkspace(dir)).sort(),
  }
}

/**
 * Cargo's `is_excluded`: an `exclude` path contains the package, and no
 * `members` entry does. Cargo compares both as paths, not as globs.
 */
function excludes(workspace: Workspace, path: string): boolean {
  const contains = (prefix: string) =>
    prefix === "." || path === prefix || path.startsWith(`${prefix}/`)
  return workspace.exclude.some(contains) && !workspace.members.some(contains)
}

async function readManifest(
  path: string,
): Promise<z.infer<typeof manifestSchema> | null> {
  try {
    const parsed = manifestSchema.safeParse(parse(await readFile(path, "utf8")))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function normalize(path: string): string {
  return posix.normalize(path).replace(/\/+$/, "")
}
