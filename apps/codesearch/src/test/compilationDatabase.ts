import { writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * Writes the `compile_commands.json` of a checkout for scip-clang: one entry
 * for each file, with its compiler arguments. A compilation database needs
 * absolute paths, so each entry gets the checkout as its folder.
 */
export async function writeCompilationDatabase(
  checkoutPath: string,
  entries: { file: string; arguments: string[] }[],
): Promise<void> {
  await writeFile(
    join(checkoutPath, "compile_commands.json"),
    JSON.stringify(
      entries.map((entry) => ({ directory: checkoutPath, ...entry })),
    ),
  )
}
