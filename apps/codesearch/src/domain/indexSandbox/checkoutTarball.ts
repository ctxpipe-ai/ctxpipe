/**
 * The checkout tarball of an index run (ADR-081, decision 2). Git never runs
 * in the sandbox: git in the broker writes the files of one commit into a
 * tarball, which the run gets through a presigned URL.
 */
import { createWriteStream } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

import { spawnBrokerStreams } from "../../utils/brokerSpawn.js"
import { brokerGitEnv } from "../../utils/git.js"

/**
 * Writes the files of `commit` of the shared clone to `outputPath` as a tar
 * file: `git archive`, with no `.git`, and each file as git stores it.
 *
 * `git archive` reads the attributes of the tree that it writes, and the
 * repository sets them: `export-ignore` drops files, `export-subst` and
 * `ident` change them, and `text`, `eol` and `working-tree-encoding` convert
 * them. Only `$GIT_DIR/info/attributes` wins over the attributes of the
 * tree. So git runs with a new, empty `GIT_DIR` that reads the objects of
 * the shared clone as alternates, with an `info/attributes` that unsets each
 * of these attributes. The shared clone stays as it was, and its checkouts
 * keep their attributes. The env is `brokerGitEnv`: no hook, no global
 * config, no filter driver.
 *
 * A tarball larger than `maxBytes`, or git that runs longer than
 * `timeoutMs`, stops the write; then the partial file is removed.
 */
export async function writeCheckoutTarball(input: {
  sharedClonePath: string
  commit: string
  outputPath: string
  maxBytes?: number
  timeoutMs?: number
}): Promise<{ bytes: number }> {
  const maxBytes = input.maxBytes ?? 4 * 1024 ** 3
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.commit))
    throw new Error("The checkout tarball needs a full commit id")
  const gitDir = await mkdtemp(join(tmpdir(), "codesearch-archive-"))
  try {
    await mkdir(join(gitDir, "objects"))
    await mkdir(join(gitDir, "refs"))
    await mkdir(join(gitDir, "info"))
    await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/none\n")
    await writeFile(
      join(gitDir, "info", "attributes"),
      "* -export-ignore -export-subst -ident -text -eol -crlf -filter -working-tree-encoding\n",
    )
    const env = brokerGitEnv({ gitDir })
    env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = join(
      input.sharedClonePath,
      "objects",
    )
    const child = spawnBrokerStreams(
      [
        "git",
        "-c",
        "core.autocrlf=false",
        "archive",
        "--format=tar",
        input.commit,
      ],
      gitDir,
      env,
    )
    child.stdin.end()
    let stderr = ""
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString()
    })
    const exited = new Promise<number | null>((resolve, reject) => {
      child.on("error", reject)
      child.on("close", resolve)
    })
    const timer = setTimeout(
      () => child.kill("SIGKILL"),
      input.timeoutMs ?? 10 * 60_000,
    )
    let bytes = 0
    try {
      await pipeline(
        child.stdout,
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length
            if (bytes > maxBytes)
              callback(
                new Error(
                  `The checkout tarball has more than ${maxBytes} bytes`,
                ),
              )
            else callback(null, chunk)
          },
        }),
        createWriteStream(input.outputPath, { flags: "wx", mode: 0o600 }),
      )
      const code = await exited
      if (code !== 0)
        throw new Error(
          `git archive failed with exit code ${code}: ${stderr.trim()}`,
        )
      return { bytes }
    } catch (error) {
      child.kill("SIGKILL")
      await rm(input.outputPath, { force: true })
      throw error
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await rm(gitDir, { recursive: true, force: true })
  }
}
