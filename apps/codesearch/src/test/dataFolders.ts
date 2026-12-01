import { chmodSync, mkdtempSync } from "node:fs"

/**
 * A data folder for a test that starts jobs in the real checkout sandbox
 * (the codesearch image, as root). It is directly in `/data`, the data
 * volume of the image, so the volume lock (`/data/.codesearch-lock`) is the
 * same for each test file: two test files never run jobs of one job uid at
 * the same time. Mode 0711, as the roots of the scope layout, so that a job
 * uid passes through it. Use it for `REPO_CACHE_DIR`, `INDEXER_CACHE_DIR`
 * and `ZOEKT_INDEX_DIR`, and remove it with `removeJobTree`.
 */
export function testDataFolder(name: string): string {
  const path = mkdtempSync(`/data/${name}-`)
  chmodSync(path, 0o711)
  return path
}
