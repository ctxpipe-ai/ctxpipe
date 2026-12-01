import { lstat, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * A root `global.json` pins the .NET SDK of a repository. Its roll-forward
 * policy (`latestPatch` when it names none) often refuses the one SDK of the
 * image, and then `dotnet restore` stops before scip-dotnet can index. For
 * the scip-dotnet run, set `sdk.rollForward` to `latestMajor`, so that the
 * newest SDK resolves any pin. The returned function puts the original file
 * back. The SDK looks for `global.json` from the working folder up, so only
 * the root file counts. A `global.json` that is not a regular file (a
 * symlink), has no SDK version, or does not parse as JSON stays as it is. A
 * crash leaves the change: the next checkout (`git checkout --force`)
 * discards it.
 */
export async function relaxDotnetSdkPin(
  checkoutPath: string,
): Promise<() => Promise<void>> {
  const path = join(checkoutPath, "global.json")
  const unchanged = async () => {}
  const info = await lstat(path).catch(() => undefined)
  if (!info?.isFile()) return unchanged
  const original = await readFile(path, "utf8")
  let parsed: { sdk?: { version?: unknown } }
  try {
    parsed = JSON.parse(original)
  } catch {
    return unchanged
  }
  if (typeof parsed?.sdk?.version !== "string") return unchanged
  await writeFile(
    path,
    JSON.stringify({
      ...parsed,
      sdk: { ...parsed.sdk, rollForward: "latestMajor" },
    }),
  )
  return () => writeFile(path, original)
}
