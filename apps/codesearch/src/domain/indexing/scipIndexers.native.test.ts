import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it } from "vitest"

import { runScipIndexer } from "./scipIndexers.js"

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const exists = async (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "ctxpipe-native-scip-"))
  const checkoutPath = join(directory, "checkout")
  const bin = join(directory, "bin")
  await mkdir(checkoutPath)
  await mkdir(bin)
  // scip-dotnet runs only for a solution or project file.
  await writeFile(join(checkoutPath, "App.csproj"), "<Project />")
  const env = { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` }
  return {
    directory,
    checkoutPath,
    env,
    async command(name: string, body: string) {
      const file = join(bin, name)
      await writeFile(file, `#!/bin/sh\nset -eu\n${body}\n`)
      await chmod(file, 0o755)
    },
    shard: (name: string) => join(directory, "shards", `${name}.scip`),
    release: () => writeFile(join(directory, "release"), "release"),
    cleanup: () => rm(directory, { recursive: true, force: true }),
  }
}

it(
  "runs one native SCIP indexer at a time, each into its own shard",
  { timeout: 30_000 },
  async () => {
    const f = await fixture()
    const runs: Promise<unknown>[] = []
    try {
      // TypeScript runs per discovered project and merges shards, so this
      // slot test uses single-process direct-output indexers.
      for (const [command, name] of [
        ["scip-dotnet", "dotnet"],
        ["debian-lsp", "debian"],
        ["scip-ruby", "ruby"],
      ] as const) {
        await f.command(
          command,
          `for output do :; done
printf '%s' ${quote(name)} > "$output"
touch ${quote(join(f.directory, `${name}.started`))}
while [ ! -f ${quote(join(f.directory, "release"))} ] && [ ! -f ${quote(join(f.directory, `release-${name}`))} ]; do sleep 0.01; done`,
        )
      }
      for (const indexerId of ["dotnet", "debian", "ruby"] as const)
        runs.push(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId,
            checkoutPath: f.checkoutPath,
            shardPath: f.shard(indexerId),
            env: f.env,
          }),
        )
      const started = async () =>
        (await readdir(f.directory))
          .filter((name) => name.endsWith(".started"))
          .map((name) => name.slice(0, -".started".length))
      const released: string[] = []
      for (const count of [1, 2, 3]) {
        await expect
          .poll(async () => (await started()).length, { timeout: 5_000 })
          .toBe(count)
        // The running indexer has no free slot to share.
        await new Promise((resolve) => setTimeout(resolve, 50))
        const running = (await started()).filter(
          (name) => !released.includes(name),
        )
        expect(running).toHaveLength(1)
        released.push(running[0] as string)
        await writeFile(join(f.directory, `release-${running[0]}`), "release")
      }
      await Promise.all(runs)
      expect(await exists(join(f.checkoutPath, "index.scip"))).toBe(false)
      for (const name of ["dotnet", "debian", "ruby"])
        expect(await readFile(f.shard(name), "utf8")).toBe(name)
    } finally {
      await f.release()
      await Promise.allSettled(runs)
      await f.cleanup()
    }
  },
)

it(
  "serializes native default-output indexers and publishes only after exit",
  { timeout: 30_000 },
  async () => {
    const f = await fixture()
    const runs: Promise<unknown>[] = []
    try {
      await writeFile(join(f.checkoutPath, "index.scip"), "stale")
      // scip-php runs only with the vendor folder of the checkout.
      await mkdir(join(f.checkoutPath, "vendor/composer"), { recursive: true })
      await writeFile(join(f.checkoutPath, "vendor/autoload.php"), "<?php\n")
      await writeFile(
        join(f.checkoutPath, "vendor/composer/installed.php"),
        "<?php return array('root' => array('reference' => 'abc'));\n",
      )
      await f.command(
        "scip-php",
        `test ! -e index.scip
printf 'native shard' > index.scip
touch ${quote(f.directory)}/"$$.started"
while [ ! -f ${quote(join(f.directory, "release"))} ] && [ ! -f ${quote(f.directory)}/"release-$$" ]; do sleep 0.01; done`,
      )
      for (const name of ["first", "second"])
        runs.push(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId: "php",
            checkoutPath: f.checkoutPath,
            shardPath: f.shard(name),
            env: f.env,
          }),
        )
      const started = async () =>
        (await readdir(f.directory)).filter((name) => name.endsWith(".started"))
      await expect
        .poll(async () => (await started()).length, { timeout: 5_000 })
        .toBe(1)
      expect(await exists(f.shard("first"))).toBe(false)
      expect(await exists(f.shard("second"))).toBe(false)
      const [first] = await started()
      if (!first) throw new Error("Missing native process receipt")
      await writeFile(
        join(f.directory, `release-${first.slice(0, -".started".length)}`),
        "release",
      )
      await expect
        .poll(async () => (await started()).length, { timeout: 5_000 })
        .toBe(2)
      const published = await Promise.all([
        exists(f.shard("first")),
        exists(f.shard("second")),
      ])
      expect(published.filter(Boolean)).toHaveLength(1)
      await f.release()
      await Promise.all(runs)
      expect(await readFile(f.shard("first"), "utf8")).toBe("native shard")
      expect(await readFile(f.shard("second"), "utf8")).toBe("native shard")
      expect(await exists(join(f.checkoutPath, "index.scip"))).toBe(false)
    } finally {
      await f.release()
      await Promise.allSettled(runs)
      await f.cleanup()
    }
  },
)

it.each([
  {
    name: "SIGKILL",
    command: "kill -KILL $$",
    message: "Codebase didn't fit available memory",
    absent: true,
  },
  {
    name: "empty shard",
    command: 'for output do :; done\n: > "$output"',
    message: "produced an empty shard",
    absent: true,
  },
  {
    name: "non-file shard",
    command: 'for output do :; done\nmkdir "$output"',
    message: "it is not a regular file",
    absent: false,
  },
])(
  "rejects $name from a native third-party indexer",
  { timeout: 30_000 },
  async ({ command, message, absent }) => {
    const f = await fixture()
    try {
      await f.command("scip-dotnet", command)
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "dotnet",
          checkoutPath: f.checkoutPath,
          shardPath: f.shard("dotnet"),
          env: f.env,
        }),
      ).rejects.toThrow(message)
      if (absent) expect(await exists(f.shard("dotnet"))).toBe(false)
    } finally {
      await f.cleanup()
    }
  },
)

// A fake TypeScript indexer: it writes an index with one document, `<name>`,
// after `--output`. The bytes are the SCIP protobuf of that index.
const typeScriptIndexer = (bytes: string) =>
  `while [ "$1" != --output ]; do shift; done
printf '${bytes}' > "$2"`

it(
  "runs scip-tsrs for each TypeScript project and scip-typescript for a project with .svelte files",
  { timeout: 30_000 },
  async () => {
    const f = await fixture()
    try {
      // Index { documents: [{ relativePath: "tsrs.ts" | "svelte.ts" }] }
      await f.command(
        "scip-tsrs",
        typeScriptIndexer("\\022\\011\\012\\007tsrs.ts"),
      )
      await f.command(
        "scip-typescript",
        typeScriptIndexer("\\022\\013\\012\\011svelte.ts"),
      )
      for (const [path, text] of [
        ["api/tsconfig.json", "{}"],
        ["web/tsconfig.json", "{}"],
        ["web/App.svelte", "<h1>Hi</h1>"],
      ] as const) {
        await mkdir(join(f.checkoutPath, path, ".."), { recursive: true })
        await writeFile(join(f.checkoutPath, path), text)
      }
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "typescript",
          checkoutPath: f.checkoutPath,
          shardPath: f.shard("typescript"),
          env: f.env,
        }),
      ).resolves.toEqual({})
      const shard = await readFile(f.shard("typescript"), "latin1")
      expect(shard).toContain("tsrs.ts")
      expect(shard).toContain("svelte.ts")
    } finally {
      await f.cleanup()
    }
  },
)

it(
  "gives the memory-fit error when the kernel stops scip-tsrs",
  { timeout: 30_000 },
  async () => {
    const f = await fixture()
    try {
      await f.command("scip-tsrs", "kill -KILL $$")
      await writeFile(join(f.checkoutPath, "tsconfig.json"), "{}")
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "typescript",
          checkoutPath: f.checkoutPath,
          shardPath: f.shard("typescript"),
          env: f.env,
        }),
      ).rejects.toThrow("Codebase didn't fit available memory")
      expect(await exists(f.shard("typescript"))).toBe(false)
    } finally {
      await f.cleanup()
    }
  },
)

it(
  "stops each child that the indexer leaves running, also when it holds the output pipe",
  { timeout: 30_000 },
  async () => {
    const f = await fixture()
    try {
      await f.command(
        "scip-dotnet",
        `for output do :; done
sleep 300 &
echo $! > ${quote(join(f.directory, "child.pid"))}
printf 'index' > "$output"`,
      )
      await runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "dotnet",
        checkoutPath: f.checkoutPath,
        shardPath: f.shard("dotnet"),
        env: f.env,
      })
      const child = Number(
        await readFile(join(f.directory, "child.pid"), "utf8"),
      )
      await expect
        .poll(
          async () =>
            (
              await readFile(`/proc/${child}/stat`, "utf8").catch(() => "")
            ).split(" ")[2] ?? "gone",
        )
        .toMatch(/^(Z|X|gone)$/)
    } finally {
      await f.cleanup()
    }
  },
)
