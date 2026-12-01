import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { z } from "zod"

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
 * property is empty. A condition in single quotes stays as it is. MSBuild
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
        /<TargetFrameworks(\s[^>]*)?>(\s*)\$\(([A-Za-z_][\w.]*)\)\s*;([^<]*)<\/TargetFrameworks>/g,
        (element, attributes: string | undefined, _, property, rest) => {
          const attrs = attributes ?? ""
          if (/Condition\s*=\s*'/.test(attrs)) return element
          const condition = attrs.match(/Condition\s*=\s*"([^"]*)"/)?.[1]
          const other = attrs.replace(/\s*Condition\s*=\s*"[^"]*"/, "")
          const when = (test: string) =>
            `${condition === undefined ? "" : `${condition} and `}'$(${property})' ${test} ''`
          return (
            `<TargetFrameworks${other} Condition="${when("!=")}">$(${property});${rest}</TargetFrameworks>` +
            `<TargetFrameworks${other} Condition="${when("==")}">${rest}</TargetFrameworks>`
          )
        },
      ),
  )
}

/**
 * Rewrite the files of the checkout whose name `matches`, and return a
 * function that puts the original bytes back. `findBuildFiles` does not
 * follow symlinks, so no write leaves the checkout.
 */
async function rewriteFiles(
  checkoutPath: string,
  matches: (name: string) => boolean,
  rewrite: (text: string) => string,
): Promise<() => Promise<void>> {
  const changed: Array<{ path: string; original: Buffer }> = []
  const restore = async () => {
    for (const { path, original } of changed) await writeFile(path, original)
  }
  try {
    for (const { dir, name } of await findBuildFiles(checkoutPath, matches)) {
      const path = join(checkoutPath, dir, name)
      const original = await readFile(path)
      const text = original.toString("utf8")
      const next = rewrite(text)
      if (next === text) continue
      changed.push({ path, original })
      await writeFile(path, next)
    }
  } catch (error) {
    await restore()
    throw error
  }
  return restore
}

function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(stripJsonComments(text.replace(/^﻿/, "")))
  } catch {
    return undefined
  }
}
