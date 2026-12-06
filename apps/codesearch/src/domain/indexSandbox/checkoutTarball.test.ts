import { execFileSync } from "node:child_process"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { writeCheckoutTarball } from "./checkoutTarball.js"

/*
 * The checkout tarball of an index run (ADR-081, decision 2): git in the
 * broker writes the files of one commit, as git stores them. Real git, on a
 * shallow bare clone as the broker keeps it.
 */

let root: string
let sharedClone: string
let commit: string

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "a",
      GIT_AUTHOR_EMAIL: "a@example.com",
      GIT_COMMITTER_NAME: "a",
      GIT_COMMITTER_EMAIL: "a@example.com",
    },
  }).trim()

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codesearch-checkout-tarball-"))
  const source = join(root, "source")
  await mkdir(join(source, "src"), { recursive: true })
  git(source, "init", "-q", "-b", "main")
  git(source, "commit", "-q", "--allow-empty", "-m", "first")
  // Attributes that would change the files in `git archive`: each must not
  // apply, so the run gets the files as git stores them.
  await writeFile(
    join(source, ".gitattributes"),
    [
      "[attr]hide export-ignore",
      "version.txt export-subst ident",
      "secret.txt export-ignore",
      "macro.txt hide",
      "*.crlf text eol=crlf",
      "",
    ].join("\n"),
  )
  await writeFile(join(source, "version.txt"), "$Format:%H$ $Id$\n")
  await writeFile(join(source, "secret.txt"), "kept\n")
  await writeFile(join(source, "macro.txt"), "kept\n")
  await writeFile(join(source, "lines.crlf"), "a\nb\n")
  await writeFile(join(source, "src", "main.go"), "package main\n")
  await writeFile(join(source, "run.sh"), "#!/bin/sh\n")
  await chmod(join(source, "run.sh"), 0o755)
  await symlink("src/main.go", join(source, "inside"))
  await symlink("../../etc/passwd", join(source, "outside"))
  git(source, "add", "-A")
  git(source, "commit", "-q", "-m", "second")
  commit = git(source, "rev-parse", "HEAD")
  // The broker keeps a shallow bare clone (`git clone --bare --depth 1`).
  git(
    root,
    "clone",
    "-q",
    "--bare",
    "--depth",
    "1",
    `file://${source}`,
    "shared.git",
  )
  sharedClone = join(root, "shared.git")
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function extract(tarball: string, name: string): Promise<string> {
  const dir = join(root, name)
  await mkdir(dir)
  execFileSync("tar", ["-xf", tarball, "-C", dir])
  return dir
}

describe("writeCheckoutTarball", () => {
  it("writes the files of the commit as git stores them, with no .git", async () => {
    const outputPath = join(root, "checkout.tar")
    const { bytes } = await writeCheckoutTarball({
      sharedClonePath: sharedClone,
      commit,
      outputPath,
    })
    expect(bytes).toBe((await stat(outputPath)).size)
    const dir = await extract(outputPath, "checkout")
    const names = execFileSync("tar", ["-tf", outputPath], { encoding: "utf8" })
      .trim()
      .split("\n")
      .sort()
    expect(names).toEqual([
      ".gitattributes",
      "inside",
      "lines.crlf",
      "macro.txt",
      "outside",
      "run.sh",
      "secret.txt",
      "src/",
      "src/main.go",
      "version.txt",
    ])
    expect(await readFile(join(dir, "version.txt"), "utf8")).toBe(
      "$Format:%H$ $Id$\n",
    )
    expect(await readFile(join(dir, "lines.crlf"), "utf8")).toBe("a\nb\n")
    expect(await readFile(join(dir, "secret.txt"), "utf8")).toBe("kept\n")
    expect(await readlink(join(dir, "inside"))).toBe("src/main.go")
    expect(await readlink(join(dir, "outside"))).toBe("../../etc/passwd")
    expect((await lstat(join(dir, "run.sh"))).mode & 0o111).not.toBe(0)
  })

  it("leaves the shared clone as it was", async () => {
    const before = execFileSync("find", [sharedClone, "-type", "f"], {
      encoding: "utf8",
    })
    await writeCheckoutTarball({
      sharedClonePath: sharedClone,
      commit,
      outputPath: join(root, "again.tar"),
    })
    expect(
      execFileSync("find", [sharedClone, "-type", "f"], { encoding: "utf8" }),
    ).toBe(before)
  })

  it("stops at the size limit, and removes the partial file", async () => {
    const outputPath = join(root, "small.tar")
    await expect(
      writeCheckoutTarball({
        sharedClonePath: sharedClone,
        commit,
        outputPath,
        maxBytes: 4096,
      }),
    ).rejects.toThrow(/4096 bytes/)
    await expect(stat(outputPath)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it.each([
    ["a ref name", "main"],
    ["an option", "--output=/tmp/x"],
    ["a short SHA", "abc1234"],
  ])("refuses %s in place of a full commit id", async (_, value) => {
    await expect(
      writeCheckoutTarball({
        sharedClonePath: sharedClone,
        commit: value,
        outputPath: join(root, "refused.tar"),
      }),
    ).rejects.toThrow(/commit id/)
  })
})
