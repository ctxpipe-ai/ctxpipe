/**
 * The outputs of a sandboxed job (ADR-079, decision 3). A job writes only its
 * checkout, its repository cache and its job folder. Thus each output path
 * that the broker names outside these folders (an output shard beside the
 * checkout) goes to the job folder for the run. After the job, the broker
 * moves each output to its real path. The job could replace an output with a
 * symlink, a FIFO or a hard link, so the move reads it only as a regular file
 * with one link (`openJobOutputFile`), and it writes a new file, which it
 * renames into place.
 */
import { randomUUID } from "node:crypto"
import { open, rename, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

import { openJobOutputFile } from "../repositories/paths.js"

type JobOutput = { jobPath: string; realPath: string }

/**
 * Replaces each argument that is one of `outputs` with a path in `outputDir`.
 * The broker makes each output path, beside the checkout and out of the
 * grants of the job, and gives it as one argument. A part that comes from
 * repository content (a folder name) is never one. The job must not be able
 * to replace `outputDir` (its parent is not the job's), because the move
 * opens the path through it.
 */
export function redirectOutputs(
  argv: readonly string[],
  { outputs, outputDir }: { outputs: readonly string[]; outputDir: string },
): { argv: string[]; outputs: JobOutput[] } {
  const moved = outputs.map((realPath, index) => ({
    jobPath: join(outputDir, `${index}-${basename(realPath)}`),
    realPath,
  }))
  return {
    argv: argv.map(
      (part) =>
        moved.find(({ realPath }) => realPath === part)?.jobPath ?? part,
    ),
    outputs: moved,
  }
}

/**
 * Moves each output that the job wrote to its real path. An output that the
 * job did not write is left out; the caller checks the result.
 */
export async function moveOutputsBack(outputs: JobOutput[]): Promise<void> {
  for (const { jobPath, realPath } of outputs) {
    const source = await openJobOutputFile(jobPath).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined
        throw error
      },
    )
    if (!source) continue
    const temporary = join(
      dirname(realPath),
      `.${basename(realPath)}.${randomUUID()}.tmp`,
    )
    try {
      const target = await open(temporary, "wx", 0o644)
      try {
        const buffer = Buffer.alloc(1024 * 1024)
        for (;;) {
          const { bytesRead } = await source.read(buffer, 0, buffer.length)
          if (bytesRead === 0) break
          await target.write(buffer, 0, bytesRead)
        }
      } finally {
        await target.close()
      }
      await rename(temporary, realPath)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    } finally {
      await source.close()
    }
  }
}
