import { randomUUID } from "node:crypto"
import { readdir, rename, rm, writeFile } from "node:fs/promises"
import { devNull } from "node:os"
import { join } from "node:path"

import { brokerGitEnv } from "../../utils/git.js"

/**
 * Writes the config of a shared clone again with only the keys that a bare
 * clone of the broker has, and removes the files of the clone that can name
 * a command or the objects of another repository (ADR-079, decision 4). The
 * environment of each broker git command cannot name a filter, textconv or
 * merge driver, an include or `core.sshCommand`, so the repository config
 * must not hold one. A clone from before the sandbox, or a broker bug, could
 * leave one; this runs before each operation on the clone. A config that git
 * cannot read fails the operation.
 */
export async function resetSharedCloneConfig(
  sharedPath: string,
): Promise<void> {
  const configPath = join(sharedPath, "config")
  // The clone is the cwd: its path holds the org and repository ids, and
  // each process can read the argv (ADR-079, decision 7). `GIT_DIR` keeps git
  // from finding a repository; `--file` reads only that file.
  const subprocess = Bun.spawn(
    ["git", "config", "--file", "config", "--no-includes", "--null", "--list"],
    {
      cwd: sharedPath,
      env: brokerGitEnv({ gitDir: devNull }),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ])
  if (exitCode !== 0)
    throw new Error(
      `Cannot read the config of a shared clone: ${stderr.trim() || `exit code ${exitCode}`}`,
    )

  const flag = /^(true|false)$/
  const kept: Record<string, RegExp> = {
    "core.repositoryformatversion": /^[01]$/,
    "core.filemode": flag,
    "core.bare": flag,
    "core.logallrefupdates": flag,
    "core.ignorecase": flag,
    "core.precomposeunicode": flag,
    "core.symlinks": flag,
    "remote.origin.url": /^[^\n]*$/,
    "remote.origin.fetch": /^[^\n]*$/,
    "extensions.objectformat": /^(sha1|sha256)$/,
  }
  const sections = new Map<string, string[]>()
  for (const entry of stdout.split("\0")) {
    const newline = entry.indexOf("\n")
    if (newline < 0) continue
    const key = entry.slice(0, newline)
    const value = entry.slice(newline + 1)
    if (!kept[key]?.test(value)) continue
    const dot = key.lastIndexOf(".")
    const section = key.slice(0, dot)
    const quoted = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
    const lines = sections.get(section) ?? []
    lines.push(`\t${key.slice(dot + 1)} = "${quoted}"`)
    sections.set(section, lines)
  }
  const text = [...sections]
    .map(([section, lines]) => {
      const [name, sub] = section.split(/\.(.*)/s)
      return [sub ? `[${name} "${sub}"]` : `[${name}]`, ...lines].join("\n")
    })
    .join("\n")
  const temporaryPath = join(sharedPath, `config.${randomUUID()}.tmp`)
  await writeFile(temporaryPath, `${text}\n`, { mode: 0o600 })
  await rename(temporaryPath, configPath)

  // Attributes that name a driver, objects of another repository, and the
  // config of a worktree.
  await rm(join(sharedPath, "info", "attributes"), { force: true })
  await rm(join(sharedPath, "objects", "info", "alternates"), { force: true })
  await rm(join(sharedPath, "objects", "info", "http-alternates"), {
    force: true,
  })
  const worktrees = join(sharedPath, "worktrees")
  for (const name of await readdir(worktrees).catch(() => [] as string[]))
    await rm(join(worktrees, name, "config.worktree"), { force: true })
}
