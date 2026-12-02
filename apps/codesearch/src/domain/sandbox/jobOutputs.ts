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
import { basename, dirname, join, sep } from "node:path"

import { openJobOutputFile } from "../repositories/paths.js"

type JobOutput = { jobPath: string; realPath: string }

/**
 * Replaces each argument that is one of `outputs`, or a `--flag=` and one of
 * them, with a path in `outputDir`, when the output is below `outputRoot` and
 * not below a granted folder. The broker makes each output path, so a part
 * that comes from repository content (a folder name) is never one. The job
 * must not be able to replace `outputDir` (its parent is not the job's),
 * because the move opens the path through it.
 */
export function redirectOutputs(
  argv: readonly string[],
  {
    outputs,
    outputRoot,
    granted,
    outputDir,
  }: {
    outputs: readonly string[]
    outputRoot: string
    granted: readonly string[]
    outputDir: string
  },
): { argv: string[]; outputs: JobOutput[] } {
  const below = (path: string, folder: string) =>
    path === folder || path.startsWith(`${folder}${sep}`)
  const moved: JobOutput[] = []
  const redirected = argv.map((part) => {
    const flag = /^--[\w-]+=/.exec(part)?.[0] ?? ""
    const path = part.slice(flag.length)
    if (
      !outputs.includes(path) ||
      !below(path, outputRoot) ||
      granted.some((dir) => below(path, dir))
    )
      return part
    const jobPath = join(outputDir, `${moved.length}-${basename(path)}`)
    moved.push({ jobPath, realPath: path })
    return `${flag}${jobPath}`
  })
  return { argv: redirected, outputs: moved }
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
