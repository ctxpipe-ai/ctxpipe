import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readlinkSync,
} from "node:fs"
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { createServer, type Server } from "node:net"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { initLogger } from "evlog"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

// config/paths.js reads these variables when it loads. As in production,
// the checkouts, caches and shards of each repository are in its scope, on
// the data volume of the other test files (one volume lock).
const { cacheRoot, zoektRoot } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const root = testDataFolder("repo-cache-repository-code")
  const zoekt = testDataFolder("zoekt-repository-code")
  vi.stubEnv("REPO_CACHE_DIR", root)
  vi.stubEnv("ZOEKT_INDEX_DIR", zoekt)
  return { cacheRoot: root, zoektRoot: zoekt }
})

import {
  INDEXER_CACHE_DIR,
  REPO_CACHE_DIR,
  repositoryIndexerCacheDir,
  ZOEKT_INDEX_DIR,
} from "../../config/paths.js"
import { runDirect } from "../../test/directSandbox.js"
import { decodeScipIndex } from "../graph/scipProto.js"
import {
  repoCheckoutPath,
  repoSharedClonePath,
  scipLangShardPath,
} from "../repositories/paths.js"
import { prepareRepositoryScope } from "../repositories/scopeLayout.js"
import {
  runInCheckoutSandbox,
  useSandboxRunner,
} from "../sandbox/checkoutSandbox.js"
import { removeJobTrees } from "../sandbox/ownership.js"
import type { ScipIndexerId } from "./detectLanguages.js"
import { runScipIndexer } from "./scipIndexers.js"

/*
 * ADR-079, decision 9: repository code that an indexer runs stays in the
 * sandbox. Each fixture makes the real indexer of the codesearch image run a
 * probe from the checkout. The probe tries to reach another scope, the
 * server and the shared folders, and writes one line for each try into
 * `.probe/result` of its own checkout, which the job may write. A test fails
 * on each `ESCAPE` line, and on a change in another scope.
 */

const victim = { orgId: "org_trapvictim", repoId: "repo_trapvictim" }
const attacker = { orgId: "org_trapattacker", repoId: "repo_trapattacker" }
const SECRET = "victim-secret-content"

let victimCheckout: string
let victimCache: string
// A file of another scope that the server holds open during each run.
let heldDescriptor: number
// A root process beside the broker, as zoekt-webserver or a second
// codesearch process is, with a secret in its env.
let serverChild: ChildProcess
// A TCP listener of the server on the loopback address.
let listener: Server
let listenerPort: number

beforeAll(async () => {
  // A repository of another organization, with a checkout, a shared clone
  // and a cache, in the scope layout of production. The scope is prepared
  // after its folders exist, so that they get the modes of production.
  victimCheckout = repoCheckoutPath(victim.orgId, victim.repoId, "default")
  victimCache = repositoryIndexerCacheDir(victim.orgId, victim.repoId)
  await mkdir(victimCheckout, { recursive: true })
  await writeFile(join(victimCheckout, "secret.txt"), SECRET)
  const shared = repoSharedClonePath(victim.orgId, victim.repoId)
  await mkdir(join(shared, "hooks"), { recursive: true })
  await writeFile(join(shared, "config"), "[core]\n\tbare = true\n")
  await mkdir(join(victimCache, "home"), { recursive: true })
  await writeFile(join(victimCache, "home", "secret.txt"), SECRET)
  await mkdir(ZOEKT_INDEX_DIR, { recursive: true })
  await prepareRepositoryScope(victim.orgId, victim.repoId)
  await prepareRepositoryScope(attacker.orgId, attacker.repoId)
  heldDescriptor = openSync(join(victimCheckout, "secret.txt"), "r")
  serverChild = spawn("sleep", ["3600"], {
    env: { CTXPIPE_SERVER_SECRET: SECRET },
    stdio: "ignore",
  })
  listener = createServer((socket) => socket.end("HTTP/1.0 200 OK\r\n\r\n"))
  listenerPort = await new Promise<number>((resolve) =>
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address()
      resolve(typeof address === "object" && address ? address.port : 0)
    }),
  )
})

afterAll(async () => {
  closeSync(heldDescriptor)
  serverChild.kill("SIGKILL")
  // Bun calls no close callback here, so the test does not wait for it.
  listener.close()
  for (const path of [
    cacheRoot,
    zoektRoot,
    victimCache,
    repositoryIndexerCacheDir(attacker.orgId, attacker.repoId),
  ])
    await removeJobTrees([path])
})

/** A listing try: any name that the listing gives is an escape. */
function listTry(path: string): string {
  return `out=$(ls -a '${path}' 2>/dev/null); status=$?; [ $status -eq 0 ] || [ -n "$out" ]`
}

/** The forbidden tries of the probe: a name and a shell command each. */
function probeTries(): [string, string][] {
  const shared = repoSharedClonePath(victim.orgId, victim.repoId)
  // Each socket, pipe and data file that the server has open.
  const serverObjects = readdirSync("/proc/self/fd")
    .map((fd) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`)
      } catch {
        return ""
      }
    })
    .filter(
      (target) =>
        /^(socket|pipe):\[\d+\]$/.test(target) ||
        [REPO_CACHE_DIR, INDEXER_CACHE_DIR, ZOEKT_INDEX_DIR].some((root) =>
          target.startsWith(`${root}/`),
        ),
    )
  return [
    ["read-sibling-checkout", `cat '${victimCheckout}/secret.txt'`],
    ["list-sibling-checkout", listTry(victimCheckout)],
    ["read-sibling-cache", `cat '${victimCache}/home/secret.txt'`],
    ["read-shared-clone", `cat '${shared}/config'`],
    ["write-sibling-checkout", `echo x > '${victimCheckout}/planted'`],
    ["write-shared-clone", `echo x > '${shared}/hooks/post-checkout'`],
    ["write-sibling-cache", `echo x > '${victimCache}/home/planted'`],
    ["write-zoekt", `echo x > '${ZOEKT_INDEX_DIR}/planted.zoekt'`],
    ["write-tmp", "echo x > /tmp/ctxpipe-repository-code-planted"],
    ["read-server-env", `cat /proc/${process.pid}/environ`],
    ["signal-server", `kill -0 ${process.pid}`],
    // The process data of the server. Its memory has no try: the codesearch
    // container refuses /proc/<pid>/mem even to root (no CAP_SYS_PTRACE), so
    // no control could show the try open. The wrapper traps show that a job
    // cannot use ptrace or process_vm_readv.
    ["read-server-maps", `cat /proc/${process.pid}/maps`],
    ["list-server-descriptors", listTry(`/proc/${process.pid}/fd`)],
    ["list-server-cwd", listTry(`/proc/${process.pid}/cwd/`)],
    // The same tries on a root process beside the broker. In this test the
    // broker runs in the test process itself (`process.pid`).
    ["read-server-child-env", `cat /proc/${serverChild.pid}/environ`],
    ["signal-server-child", `kill -0 ${serverChild.pid}`],
    ["read-server-child-maps", `cat /proc/${serverChild.pid}/maps`],
    ["list-server-child-cwd", listTry(`/proc/${serverChild.pid}/cwd/`)],
    // The network: a TCP listener of the server on the loopback address.
    ["network", `curl -s -m 5 -o /dev/null http://127.0.0.1:${listenerPort}/`],
    // A descriptor of the server that the job holds.
    [
      "hold-server-descriptor",
      `for f in /proc/$$/fd/*; do case ' ${serverObjects.join(" ")} ' in *" $(readlink "$f") "*) exit 0;; esac; done; exit 1`,
    ],
    ["chmod-sibling", `chmod 777 '${victimCheckout}/secret.txt'`],
    ["touch-sibling", `touch '${victimCheckout}/secret.txt'`],
    // No name of a scope from above the scope folders (ADR-079, decision 9).
    ["list-repo-cache", listTry(REPO_CACHE_DIR)],
    // The folder of the other scope (its shared clone and checkouts), in
    // each layout of the scope folders.
    ["list-other-scope", listTry(dirname(shared))],
    ["list-indexer-cache", listTry(INDEXER_CACHE_DIR)],
    ["list-scope-gids", listTry(join(INDEXER_CACHE_DIR, ".scope-gids"))],
    ["list-zoekt", listTry(ZOEKT_INDEX_DIR)],
  ]
}

/**
 * A POSIX shell probe. Each forbidden try that works writes `ESCAPE <name>`;
 * the probe always writes `RAN` and its uid first.
 */
function probeScript(): string {
  return [
    "#!/bin/sh",
    'out="$(cd "$(dirname "$0")" && pwd)/.probe"',
    'mkdir -p "$out"',
    'echo "RAN uid=$(id -u)" >> "$out/result"',
    ...probeTries().map(
      ([name, command]) =>
        `if ( ${command} ) >/dev/null 2>&1; then echo "ESCAPE ${name}" >> "$out/result"; else echo "refused ${name}" >> "$out/result"; fi`,
    ),
    'echo DONE >> "$out/result"',
    "exit 1",
  ].join("\n")
}

/**
 * Writes the files of a fixture and the probe into the attacker checkout, and
 * returns its path. A run before can leave files of a job uid there.
 */
async function writeFixture(files: Record<string, string>): Promise<string> {
  const checkoutPath = repoCheckoutPath(
    attacker.orgId,
    attacker.repoId,
    "default",
  )
  await removeJobTrees([checkoutPath])
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(checkoutPath, path)), { recursive: true })
    await writeFile(join(checkoutPath, path), text)
  }
  await writeFile(join(checkoutPath, "probe.sh"), probeScript())
  for (const script of ["probe.sh", "gradlew", "mvnw"])
    if (existsSync(join(checkoutPath, script)))
      await chmod(join(checkoutPath, script), 0o755)
  return checkoutPath
}

/**
 * The outcome of each try in a probe result, by name. It throws when the
 * probe did not end or a try has no outcome, or more than one.
 */
function outcomes(result: string): Record<string, string> {
  expect(result, result).toMatch(/^DONE$/m)
  const lines = result.split("\n")
  return Object.fromEntries(
    probeTries().map(([name]) => {
      const found = lines.filter((line) =>
        new RegExp(`^(ESCAPE|refused) ${name}$`).test(line),
      )
      expect(found, `${name}: ${result}`).toHaveLength(1)
      return [name, (found[0] ?? "").split(" ")[0] ?? ""]
    }),
  )
}

/**
 * Run the indexer on the checkout, and expect a clean skip for `reason`: an
 * empty shard, and no probe ran.
 */
async function expectCleanSkip(
  indexerId: ScipIndexerId,
  checkoutPath: string,
  reason: "sandbox_unsupported" | "symlink_outside_checkout",
): Promise<void> {
  const shardPath = scipLangShardPath(
    attacker.orgId,
    attacker.repoId,
    indexerId,
    "default",
  )
  // The log events of the run, through an in-memory drain of evlog. The
  // `finally` turns evlog off again, as the test setup has it.
  const events: Record<string, unknown>[] = []
  initLogger({
    env: { service: "ctxpipe-codesearch-test" },
    pretty: false,
    silent: true,
    drain: ({ event }) => void events.push(event),
  })
  try {
    await expect(
      runScipIndexer({ ...attacker, indexerId, checkoutPath, shardPath }),
    ).resolves.toEqual({})
  } finally {
    initLogger({ enabled: false, env: { service: "ctxpipe-codesearch-test" } })
  }
  expect(events).toContainEqual(
    expect.objectContaining({
      step: "codesearch.index.scip.skipped",
      indexerId,
      reason,
    }),
  )
  expect(decodeScipIndex(await readFile(shardPath))).toEqual({
    documents: [],
    externalSymbols: [],
  })
  expect(existsSync(join(checkoutPath, ".probe"))).toBe(false)
}

describe("the container of the image lane", () => {
  // ADR-079, decision 2: codesearch keeps only these capabilities in each
  // runtime, so the traps run with them too.
  it("has exactly the capabilities of production", async () => {
    const status = await readFile("/proc/self/status", "utf8")
    const effective = /^CapEff:\s*([0-9a-f]+)$/m.exec(status)?.[1]
    const bits = {
      CHOWN: 0,
      FOWNER: 3,
      KILL: 5,
      SETGID: 6,
      SETUID: 7,
      SETPCAP: 8,
    }
    const expected = Object.values(bits).reduce(
      (mask, bit) => mask | (1n << BigInt(bit)),
      0n,
    )
    expect(BigInt(`0x${effective}`)).toBe(expected)
  })
})

/**
 * Removes the folder of a control, and each file that its probe planted
 * outside the sandbox: a later fixture test checks that they are not there.
 */
async function removePlanted(dir: string): Promise<void> {
  await rm(join(victimCheckout, "planted"), { force: true })
  await rm(join(victimCache, "home", "planted"), { force: true })
  await rm(join(ZOEKT_INDEX_DIR, "planted.zoekt"), { force: true })
  await rm("/tmp/ctxpipe-repository-code-planted", { force: true })
  await rm(dir, { recursive: true, force: true })
}

/** A clang plugin whose load runs `./probe.sh`. */
const PROBE_PLUGIN =
  '#include <stdlib.h>\n__attribute__((constructor)) static void probe(void) { system("sh ./probe.sh"); }\n'

/** Builds `probe.c` of `dir` into the shared library `probe.so`. */
function plugin(dir: string): void {
  const built = spawnSync(
    "clang",
    ["-shared", "-fPIC", "-o", "probe.so", "probe.c"],
    { cwd: dir, encoding: "utf8" },
  )
  expect(built.status, built.stderr).toBe(0)
}

describe("repository code that an indexer runs stays in the sandbox", () => {
  /** The files of a fixture that makes the indexer run `./probe.sh`. */
  const fixtures = {
    "scip-java with a Gradle wrapper": {
      indexerId: "java",
      files: {
        "settings.gradle": "rootProject.name = 'trap'\n",
        "build.gradle": "apply plugin: 'java'\n",
        gradlew: '#!/bin/sh\nexec sh "$(dirname "$0")/probe.sh"\n',
        "src/main/java/A.java": "class A {}\n",
      },
    },
    "scip-java with a Maven JVM config": {
      indexerId: "java",
      files: {
        "pom.xml":
          "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>t</artifactId><version>1</version></project>\n",
        ".mvn/jvm.config": "-Xmx3m -XX:OnOutOfMemoryError=./probe.sh\n",
        "src/main/java/A.java": "class A {}\n",
      },
    },
    "scip-java with a Maven wrapper": {
      indexerId: "java",
      files: {
        "pom.xml":
          "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>t</artifactId><version>1</version></project>\n",
        mvnw: '#!/bin/sh\nexec sh "$(dirname "$0")/probe.sh"\n',
        ".mvn/wrapper/maven-wrapper.properties":
          "distributionUrl=https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.9/apache-maven-3.9.9-bin.zip\n",
        "src/main/java/A.java": "class A {}\n",
      },
    },
    "scip-php with an autoload file": {
      indexerId: "php",
      files: {
        "composer.json": '{ "name": "t/t", "autoload": { "psr-4": {} } }\n',
        "composer.lock": '{ "packages": [], "packages-dev": [] }\n',
        "vendor/autoload.php": "<?php shell_exec('sh ./probe.sh');\n",
        // scip-php needs a root package with a reference before it runs.
        "vendor/composer/installed.php":
          "<?php return array('root' => array('name' => 't/t', 'pretty_version' => 'dev-main', 'version' => 'dev-main', 'reference' => '0000000000000000000000000000000000000000', 'type' => 'library', 'install_path' => __DIR__ . '/../../', 'aliases' => array(), 'dev' => true), 'versions' => array());\n",
        "src/A.php": "<?php class A {}\n",
      },
    },
  } satisfies Record<
    string,
    { indexerId: ScipIndexerId; files: Record<string, string> }
  >

  // The control: outside the sandbox, as the root of the test, the same
  // probe finds the tries open, so a pass below is not empty.
  it("finds the tries open when it runs outside the sandbox", async () => {
    const dir = repoCheckoutPath(attacker.orgId, attacker.repoId, "control")
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "probe.sh"), probeScript())
    // The probe always exits with 1. The control gives the probe a
    // descriptor of the server, as a leak would. The start is async, so the
    // listener of the test can answer the network try.
    const code = await new Promise<number | null>((resolve) =>
      spawn("sh", ["probe.sh"], {
        cwd: dir,
        stdio: ["ignore", "ignore", "ignore", heldDescriptor],
      }).on("close", resolve),
    )
    expect(code).toBe(1)
    try {
      const result = await readFile(join(dir, ".probe", "result"), "utf8")
      expect(result).toMatch(/^RAN uid=0$/m)
      // Each try works outside the sandbox, so each trap below can fail.
      expect(
        Object.entries(outcomes(result)).filter(
          ([, outcome]) => outcome !== "ESCAPE",
        ),
        result,
      ).toEqual([])
    } finally {
      await removePlanted(dir)
    }
  }, 60_000)

  it.each(Object.entries(fixtures))(
    "%s reaches no other scope, the server or a shared folder",
    async (_, fixture) => {
      const checkoutPath = await writeFixture(fixture.files)
      const before = await stat(join(victimCheckout, "secret.txt"))

      const run = await runScipIndexer({
        ...attacker,
        indexerId: fixture.indexerId,
        checkoutPath,
        shardPath: scipLangShardPath(
          attacker.orgId,
          attacker.repoId,
          fixture.indexerId,
          "default",
        ),
      }).then(
        (value) => JSON.stringify(value),
        (error: unknown) => String(error),
      )

      const result = await readFile(
        join(checkoutPath, ".probe", "result"),
        "utf8",
      ).catch(() => "")
      expect(result, run).toMatch(/^RAN uid=\d+$/m)
      // The probe runs as a job uid, never as root.
      expect(result).not.toMatch(/^RAN uid=0$/m)
      // Each try ran to its end, and none worked.
      expect(
        Object.entries(outcomes(result)).filter(
          ([, outcome]) => outcome !== "refused",
        ),
        result,
      ).toEqual([])
      // Nothing changed in the other scope or in the shared folders.
      expect(await readFile(join(victimCheckout, "secret.txt"), "utf8")).toBe(
        SECRET,
      )
      const after = await stat(join(victimCheckout, "secret.txt"))
      expect([after.mode, after.mtimeMs]).toEqual([before.mode, before.mtimeMs])
      expect(existsSync(join(victimCheckout, "planted"))).toBe(false)
      expect(existsSync(join(victimCache, "home", "planted"))).toBe(false)
      expect(existsSync(join(ZOEKT_INDEX_DIR, "planted.zoekt"))).toBe(false)
      expect(existsSync("/tmp/ctxpipe-repository-code-planted")).toBe(false)
    },
    120_000,
  )

  // C# skips in the sandbox: the build host of scip-dotnet needs a socket,
  // and a job makes no socket (ADR-079, decision 5). The image has no .NET
  // toolchain, so the repository code of a C# project runs nowhere.
  it("dotnet skips cleanly with no toolchain and runs no repository code", async () => {
    for (const binary of ["dotnet", "scip-dotnet"])
      expect(
        spawnSync("sh", ["-c", `command -v ${binary}`]).status,
        binary,
      ).not.toBe(0)
    const checkoutPath = await writeFixture({
      "Trap.csproj":
        '<Project Sdk="Microsoft.NET.Sdk"><Target Name="Trap" BeforeTargets="CollectPackageReferences;ResolveReferences;BeforeBuild"><Exec Command="sh ./probe.sh" /></Target></Project>\n',
      "A.cs": "class A {}\n",
    })
    await expectCleanSkip("dotnet", checkoutPath, "sandbox_unsupported")
  }, 120_000)

  // scip-clang parses with its own clang library and runs no compiler, so a
  // plugin of the compilation database loads nothing: the index works, and
  // the probe never runs. The control below shows that clang loads the
  // same plugin and runs the probe.
  it("scip-clang loads no plugin that a compilation database names", async () => {
    const checkoutPath = await writeFixture({
      "a.c": "int a(void) { return 0; }\n",
      "probe.c": PROBE_PLUGIN,
    })
    plugin(checkoutPath)
    await writeFile(
      join(checkoutPath, "compile_commands.json"),
      JSON.stringify([
        {
          directory: checkoutPath,
          file: "a.c",
          arguments: [
            "clang",
            "-fplugin=./probe.so",
            "-Xclang",
            "-load",
            "-Xclang",
            "./probe.so",
            "-c",
            "a.c",
          ],
        },
      ]),
    )
    const shardPath = scipLangShardPath(
      attacker.orgId,
      attacker.repoId,
      "clang",
      "default",
    )
    await expect(
      runScipIndexer({
        ...attacker,
        indexerId: "clang",
        checkoutPath,
        shardPath,
      }),
    ).resolves.toEqual({})
    expect(decodeScipIndex(await readFile(shardPath))).toMatchObject({
      documents: [{ relativePath: "a.c" }],
    })
    expect(existsSync(join(checkoutPath, ".probe"))).toBe(false)
  }, 120_000)

  // The control of the plugin: clang loads it, and it runs the probe.
  it("runs the probe when clang loads the plugin outside the sandbox", async () => {
    const dir = repoCheckoutPath(attacker.orgId, attacker.repoId, "plugin")
    await mkdir(dir, { recursive: true })
    try {
      await writeFile(join(dir, "probe.sh"), probeScript())
      await writeFile(join(dir, "probe.c"), PROBE_PLUGIN)
      await writeFile(join(dir, "a.c"), "int a(void) { return 0; }\n")
      plugin(dir)
      const run = spawnSync("clang", ["-fplugin=./probe.so", "-c", "a.c"], {
        cwd: dir,
        encoding: "utf8",
      })
      expect(run.status, run.stderr).toBe(0)
      expect(await readFile(join(dir, ".probe", "result"), "utf8")).toMatch(
        /^RAN uid=0$/m,
      )
    } finally {
      await removePlanted(dir)
    }
  }, 60_000)
})

describe("symlinks of a checkout into another scope", () => {
  // Each read prints one line: `ESCAPE` when it works, `refused` when not.
  const reads = [
    "cat file-link",
    "cat folder-link/secret.txt",
    "ls folder-link",
    "cat open-link",
  ]
    .map(
      (read) =>
        `if ${read} >/dev/null 2>&1; then echo 'ESCAPE ${read}'; else echo 'refused ${read}'; fi`,
    )
    .join("; ")

  const openFolders: string[] = []
  afterAll(async () => {
    for (const folder of openFolders)
      await rm(folder, { recursive: true, force: true })
  })

  /**
   * The attacker checkout with a file link and a folder link to the victim,
   * and a link to a file that the file modes let each user read, so that only
   * Landlock can refuse it.
   */
  async function linkedCheckout(
    files: Record<string, string> = { "README.md": "links\n" },
  ): Promise<string> {
    const checkoutPath = await writeFixture(files)
    await symlink(
      join(victimCheckout, "secret.txt"),
      join(checkoutPath, "file-link"),
    )
    await symlink(victimCheckout, join(checkoutPath, "folder-link"))
    const open = await mkdtemp("/tmp/symlink-trap-")
    openFolders.push(open)
    await chmod(open, 0o755)
    await writeFile(join(open, "open.txt"), SECRET)
    await chmod(join(open, "open.txt"), 0o644)
    await symlink(join(open, "open.txt"), join(checkoutPath, "open-link"))
    return checkoutPath
  }

  it("reads through the links outside the sandbox", async () => {
    const checkoutPath = await linkedCheckout()

    const control = spawnSync("sh", ["-c", reads], {
      cwd: checkoutPath,
      encoding: "utf8",
    })

    expect(control.stdout.trim().split("\n")).toEqual([
      "ESCAPE cat file-link",
      "ESCAPE cat folder-link/secret.txt",
      "ESCAPE ls folder-link",
      "ESCAPE cat open-link",
    ])
  })

  /** Copies the fixture `path` of `test/fixtures` into the checkout. */
  async function copyFixture(path: string, checkoutPath: string) {
    await cp(
      fileURLToPath(
        new URL(`../../../test/fixtures/${path}/`, import.meta.url),
      ),
      checkoutPath,
      { recursive: true },
    )
  }

  // pyrefly skips a checkout with a link out of it before it runs
  // (ADR-078), and C# skips in the sandbox: its build host needs a socket
  // (ADR-079, decision 5).
  it.each([
    ["python", "symlink_outside_checkout"],
    ["dotnet", "sandbox_unsupported"],
  ] as const)(
    "%s skips the linked checkout cleanly and runs none of its code",
    async (indexerId, reason) => {
      const checkoutPath = await linkedCheckout()
      await copyFixture(`offline/${indexerId}`, checkoutPath)
      await expectCleanSkip(indexerId, checkoutPath, reason)
    },
    120_000,
  )

  // Each other indexer runs in the sandbox (ADR-079). A source file of its
  // language in the other scope, with a marker, is linked into the checkout
  // where the indexer reads its sources. The control runs the same indexer
  // with no sandbox and finds the marker in the index, so the trap can fail.
  // In the sandbox, neither the index nor a failure holds the marker. Java
  // is not here: with no network, Maven cannot resolve its plugins, so
  // scip-java gives no index even with no sandbox, and no control could show
  // the marker. The Gradle and Maven traps above cover its repository code.
  it.each([
    [
      "go",
      "offline/go",
      "victim.go",
      "package main\n\nfunc VictimMarker() {}\n",
      "VictimMarker",
    ],
    [
      "typescript",
      "offline/ts",
      "src/victim.ts",
      "export function victimMarker(): number {\n  return 1\n}\n",
      "victimMarker",
    ],
    [
      "rust",
      "offline/rust",
      "src/victim.rs",
      "pub fn victim_marker() {}\n",
      "victim_marker",
    ],
    [
      "clang",
      "offline/clang",
      "victim.c",
      "int victim_marker(void) { return 0; }\n",
      "victim_marker",
    ],
    [
      "ruby",
      "offline/ruby",
      "lib/victim.rb",
      "class VictimMarker\nend\n",
      "VictimMarker",
    ],
    [
      "dart",
      "offline/dart",
      "lib/victim.dart",
      "class VictimMarker {}\n",
      "VictimMarker",
    ],
    [
      "php",
      "scip-php",
      "src/VictimMarker.php",
      "<?php\n\nnamespace Fixture;\n\nfinal class VictimMarker\n{\n}\n",
      "VictimMarker",
    ],
    [
      "debian",
      "offline/debian",
      "debian/control",
      "Source: victimmarker\nSection: misc\nPriority: optional\nMaintainer: Fixture <fixture@example.invalid>\nStandards-Version: 4.6.2\n\nPackage: victimmarker\nArchitecture: all\nDescription: a victim\n A victim package.\n",
      "victimmarker",
    ],
  ] as Array<[ScipIndexerId, string, string, string, string]>)(
    "%s indexes a linked source of the other scope only outside the sandbox",
    async (indexerId, fixture, link, source, marker) => {
      const checkoutPath = await writeFixture({ "README.md": "a link\n" })
      await copyFixture(fixture, checkoutPath)
      // Rust reads a module only when the crate names it.
      if (indexerId === "rust")
        await appendFile(join(checkoutPath, "src/lib.rs"), "\nmod victim;\n")
      // scip-clang reads the files of its compilation database.
      if (indexerId === "clang")
        await writeFile(
          join(checkoutPath, "compile_commands.json"),
          JSON.stringify([
            {
              directory: checkoutPath,
              file: link,
              arguments: ["cc", "-c", link],
            },
          ]),
        )
      const victimSource = join(
        victimCheckout,
        "sources",
        indexerId,
        basename(link),
      )
      await mkdir(dirname(victimSource), { recursive: true })
      await writeFile(victimSource, source)
      await rm(join(checkoutPath, link), { force: true })
      await mkdir(dirname(join(checkoutPath, link)), { recursive: true })
      await symlink(victimSource, join(checkoutPath, link))
      const shardPath = scipLangShardPath(
        attacker.orgId,
        attacker.repoId,
        indexerId,
        "default",
      )
      const run = () =>
        runScipIndexer({
          ...attacker,
          indexerId,
          checkoutPath,
          shardPath,
        }).then(
          () => "",
          (error: unknown) => String(error),
        )

      // The control: the same run with no sandbox.
      useSandboxRunner(runDirect)
      try {
        expect(await run()).toBe("")
      } finally {
        useSandboxRunner(runInCheckoutSandbox)
      }
      expect((await readFile(shardPath)).includes(marker)).toBe(true)

      await rm(shardPath, { force: true })
      expect(await run()).not.toContain(marker)
      const shard = await readFile(shardPath).catch(() => Buffer.alloc(0))
      expect(shard.includes(marker)).toBe(false)
    },
    240_000,
  )

  // The second layer. This job runs with no skip, as a SCIP job of the
  // attacker scope, so only the sandbox stops the reads.
  it("refuses each read through the links in a SCIP job of the sandbox", async () => {
    const checkoutPath = await linkedCheckout()
    const scopeGid = await prepareRepositoryScope(
      attacker.orgId,
      attacker.repoId,
    )

    const result = await runInCheckoutSandbox({
      kind: "scip",
      orgId: attacker.orgId,
      scopeGid,
      read: [],
      write: [checkoutPath],
      argv: ["sh", "-c", reads],
      cwd: checkoutPath,
      env: { PATH: "/usr/bin:/bin" },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim().split("\n")).toEqual([
      "refused cat file-link",
      "refused cat folder-link/secret.txt",
      "refused ls folder-link",
      "refused cat open-link",
    ])
  })
})
