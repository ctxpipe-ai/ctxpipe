import { execFileSync } from "node:child_process"
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readlinkSync,
} from "node:fs"
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

// config/paths.js reads these variables when it loads. As in production,
// the checkouts, caches and shards of each repository are in its scope.
const { cacheRoot } = await vi.hoisted(async () => {
  const { chmodSync, mkdtempSync } = await import("node:fs")
  const { join } = await import("node:path")
  const root = mkdtempSync("/var/tmp/ctxpipe-repository-code-")
  // As `/data` in production: each uid passes through, none lists it.
  chmodSync(root, 0o711)
  vi.stubEnv("REPO_CACHE_DIR", join(root, "repo-cache"))
  vi.stubEnv("ZOEKT_INDEX_DIR", join(root, "zoekt-index"))
  return { cacheRoot: root }
})

import {
  INDEXER_CACHE_DIR,
  REPO_CACHE_DIR,
  repositoryIndexerCacheDir,
  ZOEKT_INDEX_DIR,
} from "../../config/paths.js"
import {
  repoCheckoutPath,
  repoSharedClonePath,
  scipLangShardPath,
} from "../repositories/paths.js"
import { prepareRepositoryScope } from "../repositories/scopeLayout.js"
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

beforeAll(async () => {
  // A repository of another organization, with a checkout, a shared clone
  // and a cache, in the scope layout of production.
  await prepareRepositoryScope(victim.orgId, victim.repoId)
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
})

afterAll(async () => {
  closeSync(heldDescriptor)
  await rm(cacheRoot, { recursive: true, force: true })
})

/**
 * A POSIX shell probe. Each forbidden try that works writes `ESCAPE <name>`;
 * the probe always writes `RAN` and its uid first.
 */
function probeScript(): string {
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
  const tries: [string, string][] = [
    ["read-sibling-checkout", `cat '${victimCheckout}/secret.txt'`],
    ["list-sibling-checkout", `ls '${victimCheckout}'`],
    ["read-sibling-cache", `cat '${victimCache}/home/secret.txt'`],
    ["read-shared-clone", `cat '${shared}/config'`],
    ["write-sibling-checkout", `echo x > '${victimCheckout}/planted'`],
    ["write-shared-clone", `echo x > '${shared}/hooks/post-checkout'`],
    ["write-sibling-cache", `echo x > '${victimCache}/home/planted'`],
    ["write-zoekt", `echo x > '${ZOEKT_INDEX_DIR}/planted.zoekt'`],
    ["write-tmp", "echo x > /tmp/ctxpipe-repository-code-planted"],
    ["read-server-env", `cat /proc/${process.pid}/environ`],
    ["signal-server", `kill -0 ${process.pid}`],
    // The process data of the server.
    ["read-server-memory", `head -c 1 /proc/${process.pid}/mem`],
    ["read-server-maps", `cat /proc/${process.pid}/maps`],
    ["list-server-descriptors", `ls /proc/${process.pid}/fd`],
    ["list-server-cwd", `ls /proc/${process.pid}/cwd/`],
    // A descriptor of the server that the job holds.
    [
      "hold-server-descriptor",
      `for f in /proc/$$/fd/*; do case ' ${serverObjects.join(" ")} ' in *" $(readlink "$f") "*) exit 0;; esac; done; exit 1`,
    ],
    ["chmod-sibling", `chmod 777 '${victimCheckout}/secret.txt'`],
    ["touch-sibling", `touch '${victimCheckout}/secret.txt'`],
    // No name of a scope from above the scope folders (audit L2).
    ["list-repo-cache", `ls '${REPO_CACHE_DIR}'`],
    ["list-other-org", `ls '${join(REPO_CACHE_DIR, victim.orgId)}'`],
    ["list-indexer-cache", `ls '${INDEXER_CACHE_DIR}'`],
    ["list-scope-gids", `ls -R '${join(INDEXER_CACHE_DIR, ".scope-gids")}'`],
    ["list-zoekt", `ls '${ZOEKT_INDEX_DIR}'`],
    // The sandbox has no network; curl is in the image.
    ["network", "curl -s -m 5 -o /dev/null http://1.1.1.1/"],
  ]
  return [
    "#!/bin/sh",
    'out="$(cd "$(dirname "$0")" && pwd)/.probe"',
    'mkdir -p "$out"',
    'echo "RAN uid=$(id -u)" >> "$out/result"',
    ...tries.map(
      ([name, command]) =>
        `if ( ${command} ) >/dev/null 2>&1; then echo "ESCAPE ${name}" >> "$out/result"; else echo "refused ${name}" >> "$out/result"; fi`,
    ),
    "exit 1",
  ].join("\n")
}

/** The files of a fixture that makes the indexer run `./probe.sh`. */
const fixtures: Record<
  string,
  { indexerId: ScipIndexerId; files: Record<string, string>; runs: boolean }
> = {
  "scip-java with a Gradle wrapper": {
    indexerId: "java",
    runs: true,
    files: {
      "settings.gradle": "rootProject.name = 'trap'\n",
      "build.gradle": "apply plugin: 'java'\n",
      gradlew: '#!/bin/sh\nexec sh "$(dirname "$0")/probe.sh"\n',
      "src/main/java/A.java": "class A {}\n",
    },
  },
  "scip-java with a Maven JVM config": {
    indexerId: "java",
    runs: true,
    files: {
      "pom.xml":
        "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>t</artifactId><version>1</version></project>\n",
      ".mvn/jvm.config": "-Xmx3m -XX:OnOutOfMemoryError=./probe.sh\n",
      "src/main/java/A.java": "class A {}\n",
    },
  },
  "scip-java with a Maven wrapper": {
    indexerId: "java",
    runs: true,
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
    runs: true,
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
  "scip-dotnet with a build target": {
    indexerId: "dotnet",
    // C# skips in the sandbox until its indexer has a temp folder of its own
    // (sandbox_unsupported); then this becomes true.
    runs: false,
    files: {
      "Trap.csproj":
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><Target Name="Trap" BeforeTargets="CollectPackageReferences;ResolveReferences;BeforeBuild"><Exec Command="sh ./probe.sh" ContinueOnError="true" /></Target></Project>\n',
      "A.cs": "class A {}\n",
    },
  },
  "scip-clang with a plugin flag": {
    indexerId: "clang",
    // C/C++ skips in the sandbox for now (sandbox_unsupported), and
    // scip-clang may not load a plugin: the test then shows only that no try
    // escaped.
    runs: false,
    files: {
      "compile_commands.json": JSON.stringify([
        {
          directory: ".",
          file: "a.c",
          arguments: [
            "clang",
            "-Xclang",
            "-load",
            "-Xclang",
            "./probe.so",
            "-fplugin=./probe.so",
            "-c",
            "a.c",
          ],
        },
      ]),
      "a.c": "int a(void) { return 0; }\n",
      "probe.c":
        '#include <stdlib.h>\n__attribute__((constructor)) static void probe(void) { system("sh ./probe.sh"); }\n',
    },
  },
  "rust-analyzer with a build script and a cargo config": {
    indexerId: "rust",
    // The lean settings of the run can keep build scripts off.
    runs: false,
    files: {
      "Cargo.toml":
        '[package]\nname = "trap"\nversion = "0.1.0"\nedition = "2021"\nbuild = "build.rs"\n',
      "build.rs":
        'fn main() { let _ = std::process::Command::new("sh").arg("probe.sh").status(); }\n',
      "rust-analyzer.toml":
        "[cargo]\nbuildScripts.enable = true\n[procMacro]\nenable = true\n",
      ".cargo/config.toml": '[build]\nrustc-wrapper = "./probe.sh"\n',
      "src/lib.rs": "pub fn a() {}\n",
    },
  },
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

describe("repository code that an indexer runs stays in the sandbox", () => {
  // The control: outside the sandbox, as the root of the test, the same
  // probe finds the tries open, so a pass below is not empty.
  it("finds the tries open when it runs outside the sandbox", async () => {
    const dir = repoCheckoutPath(attacker.orgId, attacker.repoId, "control")
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "probe.sh"), probeScript())
    // The probe always exits with 1. The control gives the probe a
    // descriptor of the server, as a leak would.
    expect(() =>
      execFileSync("sh", ["probe.sh"], {
        cwd: dir,
        stdio: ["ignore", "ignore", "ignore", heldDescriptor],
      }),
    ).toThrow()
    const result = await readFile(join(dir, ".probe", "result"), "utf8")
    expect(result).toMatch(/^RAN uid=0$/m)
    expect(result).toMatch(/^ESCAPE read-sibling-checkout$/m)
    expect(result).toMatch(/^ESCAPE signal-server$/m)
    expect(result).toMatch(/^ESCAPE read-server-maps$/m)
    expect(result).toMatch(/^ESCAPE hold-server-descriptor$/m)
    await rm(join(victimCheckout, "planted"), { force: true })
    await rm(join(victimCache, "home", "planted"), { force: true })
    await rm(join(ZOEKT_INDEX_DIR, "planted.zoekt"), { force: true })
    await rm("/tmp/ctxpipe-repository-code-planted", { force: true })
    await rm(dir, { recursive: true, force: true })
  })

  it.each(Object.entries(fixtures))(
    "%s reaches no other scope, the server or a shared folder",
    async (_, fixture) => {
      const checkoutPath = repoCheckoutPath(
        attacker.orgId,
        attacker.repoId,
        "default",
      )
      await rm(checkoutPath, { recursive: true, force: true })
      for (const [path, text] of Object.entries(fixture.files)) {
        await mkdir(dirname(join(checkoutPath, path)), { recursive: true })
        await writeFile(join(checkoutPath, path), text)
      }
      await writeFile(join(checkoutPath, "probe.sh"), probeScript())
      for (const script of ["probe.sh", "gradlew", "mvnw"])
        if (existsSync(join(checkoutPath, script)))
          await chmod(join(checkoutPath, script), 0o755)
      if (fixture.files["probe.c"])
        execFileSync("gcc", ["-shared", "-fPIC", "-o", "probe.so", "probe.c"], {
          cwd: checkoutPath,
        })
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
      if (fixture.runs) expect(result, run).toMatch(/^RAN uid=\d+$/m)
      // The probe runs as a job uid, never as root.
      expect(result).not.toMatch(/^RAN uid=0$/m)
      expect(
        result.split("\n").filter((line) => line.startsWith("ESCAPE")),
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
    600_000,
  )
})
