import { posix } from "node:path"

import { z } from "zod"

import {
  readContainedFile,
  replaceCheckoutFile,
} from "../repositories/paths.js"
import { findBuildFiles } from "./buildRoots.js"
import { stripJsonComments } from "./typeScriptProjects.js"

/**
 * Prepare the checkout for the scip-dotnet run (`relaxDotnetSdkPin`,
 * `splitEmptyTargetFrameworks`). The returned function puts the original
 * bytes of each changed file back. A crash leaves the changes: the next
 * checkout (`git checkout --force`) discards them.
 */
export async function prepareDotnetCheckout(
  checkoutPath: string,
): Promise<() => Promise<void>> {
  const restoreSdkPin = await relaxDotnetSdkPin(checkoutPath)
  try {
    const restoreTargetFrameworks =
      await splitEmptyTargetFrameworks(checkoutPath)
    return async () => {
      await restoreTargetFrameworks()
      await restoreSdkPin()
    }
  } catch (error) {
    await restoreSdkPin()
    throw error
  }
}

const globalJsonSchema = z
  .object({ sdk: z.object({ version: z.string() }).loose() })
  .loose()

/**
 * A `global.json` pins the .NET SDK of a repository. Its roll-forward policy
 * (`latestPatch` when it names none) often refuses the one SDK of the image,
 * and then `dotnet restore` stops before scip-dotnet can index. Set
 * `sdk.rollForward` to `latestMajor` in each `global.json` of the checkout
 * (the SDK and MSBuild look for it from each project folder up), so that the
 * newest SDK resolves any pin. One with no SDK version, or one that does not
 * parse, stays as it is; comments, trailing commas and a byte order mark
 * parse, as in .NET.
 */
export function relaxDotnetSdkPin(
  checkoutPath: string,
): Promise<() => Promise<void>> {
  return rewriteFiles(
    checkoutPath,
    (name) => name === "global.json",
    (text) => {
      const parsed = globalJsonSchema.safeParse(parseJsonc(text))
      if (!parsed.success) return text
      return JSON.stringify({
        ...parsed.data,
        sdk: { ...parsed.data.sdk, rollForward: "latestMajor" },
      })
    },
  )
}

/**
 * A `<TargetFrameworks>` that starts with a property and a semicolon
 * (`$(TargetFrameworks);net10.0`) starts with an empty entry when the
 * property is empty, as it is on Linux when it is set only for Windows. The
 * MSBuild workspace of scip-dotnet then fails on the project ("Project does
 * not contain 'Compile' target"). Split each such element in two: the
 * original when the property is not empty, and the list without it when the
 * property is empty. MSBuild
 * escapes the result of a property function, so a trim there gives one
 * framework, not a list.
 */
export function splitEmptyTargetFrameworks(
  checkoutPath: string,
): Promise<() => Promise<void>> {
  return rewriteFiles(
    checkoutPath,
    (name) => /\.(csproj|vbproj|fsproj|props|targets)$/.test(name),
    (text) =>
      text.replace(
        /<TargetFrameworks(\s(?:[^>"']|"[^"]*"|'[^']*')*)?>(\s*)\$\(([A-Za-z_][\w.]*)\)\s*;([^<]*)<\/TargetFrameworks>/g,
        (_, attributes: string | undefined, __, property, rest) => {
          const conditionAttribute =
            /\s*Condition\s*=\s*(?:"([^"]*)"|'([^']*)')/
          const match = (attributes ?? "").match(conditionAttribute)
          // The new attribute is in double quotes, so a double quote of a
          // condition in single quotes becomes `&quot;`.
          const condition = match?.[1] ?? match?.[2]?.replaceAll('"', "&quot;")
          const otherAttributes = (attributes ?? "").replace(
            conditionAttribute,
            "",
          )
          // `and` binds before `or`: the old condition keeps its parentheses.
          const conditionWith = (test: string) =>
            `${condition === undefined ? "" : `(${condition}) and `}'$(${property})' ${test} ''`
          return (
            `<TargetFrameworks${otherAttributes} Condition="${conditionWith("!=")}">$(${property});${rest}</TargetFrameworks>` +
            `<TargetFrameworks${otherAttributes} Condition="${conditionWith("==")}">${rest}</TargetFrameworks>`
          )
        },
      ),
  )
}

/**
 * Rewrite the files of the checkout whose name `matches`, and return a
 * function that puts the original bytes back. The reads and the writes are
 * those of hostile data (ADR-079, decision 4): a contained read with a size
 * limit, and a write that replaces the entry, so that a symlink or a FIFO at
 * the path is never followed. A file above the limit stays as it is.
 */
async function rewriteFiles(
  checkoutPath: string,
  matches: (name: string) => boolean,
  rewrite: (text: string) => string,
): Promise<() => Promise<void>> {
  const changed: Array<{ path: string; original: Buffer }> = []
  const restore = async () => {
    for (const { path, original } of changed)
      await replaceCheckoutFile(checkoutPath, path, original)
  }
  try {
    for (const { dir, name } of await findBuildFiles(checkoutPath, matches)) {
      const path = posix.join(dir, name)
      const original = await readContainedFile(
        checkoutPath,
        path,
        "",
        1024 * 1024,
      )
      if ("tooLarge" in original) continue
      const text = original.toString("utf8")
      const next = rewrite(text)
      if (next === text) continue
      changed.push({ path, original })
      await replaceCheckoutFile(checkoutPath, path, next)
    }
  } catch (error) {
    await restore()
    throw error
  }
  return restore
}

function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(stripJsonComments(text.replace(/^\uFEFF/, "")))
  } catch {
    return undefined
  }
}
