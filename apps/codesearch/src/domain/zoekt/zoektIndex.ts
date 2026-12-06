/**
 * The `zoekt-index` command of the Zoekt phase and of an index run in its
 * isolated sandbox (ADR-081): one build of the checkout in the cwd, with the
 * repository metadata from a file.
 */
export function zoektIndexArgv(indexDir: string, metaPath: string): string[] {
  return [
    "zoekt-index",
    "-index",
    indexDir,
    "-parallelism",
    "1",
    "-meta",
    metaPath,
    // The checkout is the cwd: its path holds the org and repository ids,
    // and each process can read this argv (ADR-079, decision 7).
    ".",
  ]
}
