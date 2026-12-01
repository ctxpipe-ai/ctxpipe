/**
 * The outputs of a sandboxed job (ADR-079, decision 3). A job writes only its
 * checkout, its repository cache and its job folder. Thus each output path of
 * its argv outside these folders (an output shard beside the checkout) goes
 * to the job folder for the run. A path there that exists already is an
 * input that the broker wrote (a config file beside the shard): the job gets
 * it to read. After the job, the broker moves each output
 * to its real path. The job could replace an output with a symlink, a FIFO or
 * a hard link, so the move reads it only as a regular file with one link
 * (`openJobOutputFile`), and it writes a new file, which it renames into
 * place.
 */
import { randomUUID } from "node:crypto"
import { lstat, open, rename, rm } from "node:fs/promises"
import { basename, dirname, join, sep } from "node:path"

import { openJobOutputFile } from "../repositories/paths.js"

type JobOutput = { jobPath: string; realPath: string }

/**
 * Replaces each argument that is (or ends in, after a `--flag=`) an absolute
 * path below `outputRoot` and not below a granted folder, and that does not
 * exist, with a path in `outputDir`. Each such path that exists is an input.
 * The job must not be able to replace `outputDir` (its parent is not the
 * job's), because the move opens the path through it.
 */
export async function redirectOutputs(
  argv: readonly string[],
  {
    outputRoot,
    granted,
    outputDir,
  }: { outputRoot: string; granted: string[]; outputDir: string },
): Promise<{ argv: string[]; outputs: JobOutput[]; inputs: string[] }> {
  const below = (path: string, folder: string) =>
    path === folder || path.startsWith(`${folder}${sep}`)
  const outputs: JobOutput[] = []
  const inputs: string[] = []
  const redirected: string[] = []
  for (const part of argv) {
    const at = part.indexOf(outputRoot)
    const path = at < 0 ? "" : part.slice(at)
    if (
      at < 0 ||
      !below(path, outputRoot) ||
      granted.some((dir) => below(path, dir))
    ) {
      redirected.push(part)
      continue
    }
    const exists = await lstat(path).then(
      () => true,
      () => false,
    )
    if (exists) {
      inputs.push(path)
      redirected.push(part)
      continue
    }
    const jobPath = join(outputDir, `${outputs.length}-${basename(path)}`)
    outputs.push({ jobPath, realPath: path })
    redirected.push(`${part.slice(0, at)}${jobPath}`)
  }
  return { argv: redirected, outputs, inputs }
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
