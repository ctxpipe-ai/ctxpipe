import { log } from "../../observability/logger.js"
import { spawnBroker } from "../../utils/brokerSpawn.js"
import { brokerGitEnv, type GitRemote } from "../../utils/git.js"
import { withGitNetworkCommand } from "../indexing/indexerProcessSemaphore.js"

async function runCommand(cmd: string[], remote: GitRemote): Promise<string> {
  // A network command: never beside a SCIP job (ADR-079, decision 7).
  const [stdout, stderr, exitCode] = await withGitNetworkCommand(async () => {
    remote.signal?.throwIfAborted()
    // A plain git remote has a time limit; Bun kills git after it. When the
    // caller is gone, the kill stops git and its HTTP helper: they are a
    // process group of their own.
    const subprocess = spawnBroker(cmd, {
      env: brokerGitEnv({ remote }),
      stdout: "pipe",
      stderr: "pipe",
      timeout: remote.limits?.timeoutMs,
      killSignal: "SIGKILL",
      detached: remote.signal !== undefined,
    })
    const kill = () => {
      try {
        process.kill(-subprocess.pid, "SIGKILL")
      } catch {
        subprocess.kill("SIGKILL")
      }
    }
    remote.signal?.addEventListener("abort", kill, { once: true })
    try {
      return await Promise.all([
        new Response(subprocess.stdout).text(),
        new Response(subprocess.stderr).text(),
        subprocess.exited,
      ])
    } finally {
      remote.signal?.removeEventListener("abort", kill)
    }
  })
  if (exitCode !== 0) {
    throw new Error(
      [
        `Command failed with exit code ${exitCode}`,
        stderr.trim() ? `stderr: ${stderr.trim()}` : "",
        stdout.trim() ? `stdout: ${stdout.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
  }
  return stdout
}

async function resolveDefaultBranch(remote: GitRemote): Promise<string> {
  let stdout: string
  try {
    stdout = await runCommand(
      ["git", "ls-remote", "--symref", "--", remote.url, "HEAD"],
      remote,
    )
  } catch (error) {
    log.error({
      step: "resolveDefaultBranch",
      gitUrl: remote.url,
      error: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
  const firstLine = stdout.split("\n")[0] ?? ""
  const match = firstLine.match(/^ref:\s+refs\/heads\/(.+)\s+HEAD$/)
  if (!match || !match[1]) {
    throw new Error("Could not resolve default branch from remote HEAD")
  }
  return match[1]
}

async function resolveBranchHash(
  remote: GitRemote,
  branch: string,
): Promise<string> {
  const stdout = await runCommand(
    ["git", "ls-remote", "--", remote.url, `refs/heads/${branch}`],
    remote,
  )
  const firstLine = stdout.split("\n")[0] ?? ""
  const hash = firstLine.split("\t")[0]
  if (!hash) {
    throw new Error(`Could not resolve hash for branch: ${branch}`)
  }
  return hash
}

/**
 * The branch and its tip on `remote` (see `repositoryGitRemote`): the
 * requested branch, or the default branch of the remote.
 */
export async function resolveRepositoryRef(input: {
  remote: GitRemote
  branch?: string
}): Promise<{ branch: string; hash: string }> {
  const branch =
    input.branch && input.branch.trim().length > 0
      ? input.branch.trim()
      : await resolveDefaultBranch(input.remote)

  const hash = await resolveBranchHash(input.remote, branch)
  return { branch, hash }
}
