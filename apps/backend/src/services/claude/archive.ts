import { unzipSync } from "fflate"

/** The API puts at most 4,096 files and one index in an archive. */
const MAX_ENTRIES = 5_000
const MAX_FILE_BYTES = 16 * 1024 * 1024
const MAX_TOTAL_BYTES = 64 * 1024 * 1024

/**
 * The files of a ZIP that `wanted` selects, in the order of the archive. The
 * archive is untrusted. Nothing goes to a disk, and the names stay names. An
 * entry with an unsafe path is skipped. The library writes each file into a
 * buffer of the size that the archive states and never makes it larger, so
 * the caps on the stated sizes hold for the real sizes. Gives null for an
 * archive that is damaged or over a cap.
 */
export function readClaudeArchive(
  bytes: Uint8Array,
  wanted: (path: string) => boolean,
): Array<{ path: string; bytes: Buffer }> | null {
  let entries = 0
  let total = 0
  try {
    const files = unzipSync(bytes, {
      filter: ({ name, originalSize }) => {
        entries += 1
        if (entries > MAX_ENTRIES) throw new Error("too many entries")
        const unsafe =
          name.length > 1_000 ||
          /^\/|\\|\0/.test(name) ||
          name.split("/").includes("..")
        if (unsafe || name.endsWith("/") || !wanted(name)) return false
        total += originalSize
        if (originalSize > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES)
          throw new Error("too large")
        return true
      },
    })
    return Object.entries(files).map(([path, data]) => ({
      path,
      bytes: Buffer.from(data),
    }))
  } catch {
    return null
  }
}
