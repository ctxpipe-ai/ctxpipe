import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { z } from "zod"

import { findBuildFiles } from "./buildRoots.js"
import { stripJsonComments } from "./typeScriptProjects.js"

const globalJsonSchema = z
  .object({ sdk: z.object({ version: z.string() }).loose() })
  .loose()

/**
 * A `global.json` pins the .NET SDK of a repository. Its roll-forward policy
 * (`latestPatch` when it names none) often refuses the one SDK of the image,
 * and then `dotnet restore` stops before scip-dotnet can index. For the
 * scip-dotnet run, set `sdk.rollForward` to `latestMajor` in each
 * `global.json` of the checkout (the SDK and MSBuild look for it from each
 * project folder up), so that the newest SDK resolves any pin. The returned
 * function puts the original bytes back. A symlinked `global.json`
 * (`findBuildFiles` skips it), one with no SDK version, or one that does not
 * parse stays as it is; comments, trailing commas and a byte order mark parse, as in .NET.
 * A crash leaves the change: the next checkout (`git checkout --force`)
 * discards it.
 */
export async function relaxDotnetSdkPin(
  checkoutPath: string,
): Promise<() => Promise<void>> {
  const changed: Array<{ path: string; original: Buffer }> = []
  const restore = async () => {
    for (const { path, original } of changed) await writeFile(path, original)
  }
  try {
    for (const { dir } of await findBuildFiles(
      checkoutPath,
      new Set(["global.json"]),
    )) {
      const path = join(checkoutPath, dir, "global.json")
      const original = await readFile(path)
      const parsed = globalJsonSchema.safeParse(parseJsonc(original))
      if (!parsed.success) continue
      changed.push({ path, original })
      await writeFile(
        path,
        JSON.stringify({
          ...parsed.data,
          sdk: { ...parsed.data.sdk, rollForward: "latestMajor" },
        }),
      )
    }
  } catch (error) {
    await restore()
    throw error
  }
  return restore
}

function parseJsonc(bytes: Buffer): unknown {
  try {
    return JSON.parse(
      stripJsonComments(bytes.toString("utf8").replace(/^\uFEFF/, "")),
    )
  } catch {
    return undefined
  }
}
