import { execFileSync, spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { Readable } from "node:stream"

import { afterAll, describe, expect, it, vi } from "vitest"

import { runDirect } from "../../test/directSandbox.js"
import { withGitNetworkCommand } from "../indexing/indexerProcessSemaphore.js"
import { repoCheckoutPath } from "../repositories/paths.js"
import { useSandboxRunner } from "../sandbox/checkoutSandbox.js"
import {
  buildAstGrepArgv,
  resolveStructuralSearchPaths,
  runStructuralSearch,
  StructuralSearchInputError,
} from "./structuralSearch.js"

// config/paths.js reads REPO_CACHE_DIR when it loads: the job folders of
// these tests are in a temp root.
const { cacheRoot } = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "structural-search-cache-")),
  )
  vi.stubEnv("REPO_CACHE_DIR", join(root, "repo-cache"))
  return { cacheRoot: root }
})
afterAll(() => rm(cacheRoot, { recursive: true, force: true }))

// The search jobs of these tests run directly, not in the checkout sandbox,
// which needs root in the codesearch image (structuralSearch.sandbox.test.ts).
useSandboxRunner(runDirect)

const repo = { orgId: "org_search", repoId: "repo_search" }

/**
 * A new checkout path of `owner` in the repository cache (not made): the
 * job folder of a search is beside it, and the argv of the job names it
 * relative to the checkout.
 */
function newCheckout(owner = repo): string {
  const checkoutPath = repoCheckoutPath(owner.orgId, owner.repoId, randomUUID())
  mkdirSync(dirname(checkoutPath), { recursive: true })
  return checkoutPath
}

// Vitest runs in Node, so give the job runner a Bun.spawn that starts the
// real job with Node. It records the argv of each call. The job has an
// empty env, and its shell finds ast-grep in its default PATH in the image;
// the PATH of the test runner goes after `path`, for a fake ast-grep.
function stubBunSpawnWithNode(path?: string): string[][] {
  const calls: string[][] = []
  vi.stubGlobal("Bun", {
    spawn: (
      argv: string[],
      options: { cwd: string; env: Record<string, string> },
    ) => {
      calls.push(argv)
      const child = spawn(argv[0] as string, argv.slice(1), {
        cwd: options.cwd,
        env: {
          ...options.env,
          PATH: [path, process.env.PATH].filter(Boolean).join(":"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      return {
        stdout: Readable.toWeb(child.stdout as Readable),
        stderr: Readable.toWeb(child.stderr as Readable),
        exited: new Promise((done) => child.on("close", done)),
      }
    },
  })
  return calls
}

// A job that writes `matches` as its match file: argv is
// `sh -c <script> sh <job folder> ...`.
function stubSearchOutput(matches: string): void {
  vi.stubGlobal("Bun", {
    spawn: vi.fn((argv: string[], options: { cwd: string }) => {
      writeFileSync(
        join(options.cwd, argv[4] as string, "matches.json"),
        matches,
      )
      return {
        stdout: new Response("").body,
        stderr: new Response("").body,
        exited: Promise.resolve(0),
      }
    }),
  })
}

describe("buildAstGrepArgv", () => {
  it("builds an ast-grep argv without shell interpretation and with no text of the request", () => {
    expect(
      buildAstGrepArgv({
        pattern: "$CALL($ARG); rm -rf /",
        lang: "typescript",
        rules: "rules.yml",
      }),
    ).toEqual([
      "ast-grep",
      "scan",
      "--config",
      "/dev/null",
      "--rule",
      "rules.yml",
      "--json=stream",
      ".",
    ])
    expect(
      buildAstGrepArgv({ pattern: "$A", lang: "bash", rules: "rules.yml" }),
    ).toEqual([
      "ast-grep",
      "run",
      "--config",
      "/dev/null",
      "--pattern",
      "$A",
      "--lang",
      "bash",
      "--json=stream",
      ".",
    ])
  })
})

describe("runStructuralSearch", () => {
  // git gives the remote URL to its HTTPS helper in argv, and a search reads
  // repository files like a job (ADR-079, decision 7).
  it("starts ast-grep only when no git network command runs", async () => {
    const checkoutPath = newCheckout()
    await mkdir(checkoutPath)
    await writeFile(join(checkoutPath, "a.py"), "call(1)\n")
    const calls = stubBunSpawnWithNode()
    let endFetch!: () => void
    const fetch = withGitNetworkCommand(
      () => new Promise<void>((done) => (endFetch = done)),
    )
    try {
      const search = runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "call($A)",
        lang: "python",
        paths: [checkoutPath],
        limit: 10,
      })
      await new Promise((done) => setTimeout(done, 50))
      expect(calls).toEqual([])
      endFetch()
      await fetch
      expect(await search).toHaveLength(1)
      expect(calls).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
      await rm(checkoutPath, { recursive: true, force: true })
    }
  })

  // ADR-079, decision 7: each process can read the argv of each other
  // process, so the argv holds no pattern and no org or repository id.
  it("gives ast-grep no pattern, glob, path, org id or repository id in argv", async () => {
    const trap = {
      orgId: "org_argvtrap",
      repoId: "repo_argvtrap",
    }
    const checkoutPath = newCheckout(trap)
    await mkdir(join(checkoutPath, "src", "secretdir"), { recursive: true })
    await writeFile(
      join(checkoutPath, "src", "secretdir", "a.py"),
      "secret_call(1)\n",
    )
    await writeFile(join(checkoutPath, "b.py"), "secret_call(2)\n")
    const calls = stubBunSpawnWithNode()

    try {
      for (const lang of ["python", undefined]) {
        const matches = await runStructuralSearch({
          ...trap,
          checkoutPath,
          pattern: "secret_call($A)",
          lang,
          globs: ["src/**", "!**/secretglob*"],
          paths: [join(checkoutPath, "src", "secretdir")],
          limit: 10,
        })
        expect(
          matches.map((match) => relative(checkoutPath, String(match.file))),
          String(lang),
        ).toEqual(["src/secretdir/a.py"])
      }
      // One sandbox job for each search: the checks without a language run
      // inside it.
      expect(calls).toHaveLength(2)
      for (const part of calls.flat()) {
        expect(part).not.toContain("secret_call")
        expect(part).not.toContain("secretdir")
        expect(part).not.toContain("secretglob")
        expect(part).not.toContain("org_argvtrap")
        expect(part).not.toContain("repo_argvtrap")
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("searches each language where the pattern parses when no language is given, and returns the fields of a run match", async () => {
    const checkoutPath = newCheckout()
    await mkdir(checkoutPath)
    await writeFile(join(checkoutPath, "main.py"), "def a(x):\n    print(x)\n")
    await writeFile(join(checkoutPath, "main.js"), "function a(x) {}\n")
    await writeFile(join(checkoutPath, "main.css"), "a { color: red }\n")
    stubBunSpawnWithNode()

    try {
      // The pattern parses in Python only; in JavaScript it is two nodes.
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "def a($X): $$$B",
        paths: [checkoutPath],
        limit: 10,
      })

      expect(
        matches.map((match) => relative(checkoutPath, String(match.file))),
      ).toEqual(["main.py"])
      expect(Object.keys(matches[0] ?? {}).sort()).toEqual([
        "charCount",
        "file",
        "language",
        "lines",
        "metaVariables",
        "range",
        "text",
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("the pattern check without a language", () => {
  it("fails the search when a check fails for another reason than a pattern that does not parse", async () => {
    // A check that ast-grep cannot run, for example after a kill.
    const bin = mkdtempSync(join(tmpdir(), "structural-search-bin-"))
    writeFileSync(join(bin, "ast-grep"), "#!/bin/sh\nexit 137\n", {
      mode: 0o755,
    })
    stubBunSpawnWithNode(bin)
    const checkoutPath = newCheckout()
    await mkdir(checkoutPath)

    try {
      await expect(
        runStructuralSearch({
          ...repo,
          checkoutPath,
          pattern: "f($A)",
          paths: [checkoutPath],
          limit: 10,
        }),
      ).rejects.toThrow(/exit code 137 when it checked the pattern for bash/)
    } finally {
      vi.unstubAllGlobals()
      rmSync(bin, { recursive: true, force: true })
    }
  })
})

describe("runStructuralSearch and ast-grep run", () => {
  // `scan` with a rule on stdin replaces `run --pattern`; each search finds
  // the files that `run` finds. With a language, neither searches a file
  // whose name has no extension of that language, also when it is named. A
  // pattern of one metavariable, which `scan` refuses, still goes to `run`,
  // over the whole checkout.
  it.each([
    { pattern: "echo $A", lang: "bash", paths: ["bin/script"] },
    { pattern: "echo $A", lang: "bash", paths: ["."] },
    { pattern: "echo $A", lang: undefined, paths: ["."] },
    { pattern: "$A", lang: "bash", paths: ["."] },
    { pattern: "$A", lang: undefined, paths: ["."] },
    { pattern: "String $F() => $E;", lang: undefined, paths: ["main.dart"] },
  ])(
    "finds the files of ast-grep run: $pattern $lang $paths",
    async ({ pattern, lang, paths }) => {
      const checkoutPath = newCheckout()
      await mkdir(join(checkoutPath, "bin"), { recursive: true })
      await writeFile(
        join(checkoutPath, "bin", "script"),
        "#!/bin/sh\necho hi\n",
      )
      await writeFile(join(checkoutPath, "run.sh"), "echo there\n")
      await writeFile(join(checkoutPath, "main.py"), "print(1)\n")
      await writeFile(
        join(checkoutPath, "main.dart"),
        "String welcome() => Greeter('ctxpipe').greet();\n",
      )
      // `run` exits with 1 when it finds nothing.
      const runFiles = spawnSync(
        "ast-grep",
        [
          "run",
          "--config",
          "/dev/null",
          "--pattern",
          pattern,
          ...(lang ? ["--lang", lang] : []),
          "--json=stream",
          "--",
          ...paths,
        ],
        { cwd: checkoutPath, encoding: "utf8" },
      )
        .stdout.split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { file: string }).file)
      stubBunSpawnWithNode()

      try {
        const matches = await runStructuralSearch({
          ...repo,
          checkoutPath,
          pattern,
          lang,
          paths: paths.map((path) => join(checkoutPath, path)),
          limit: 1000,
        })

        // Each case but the file with no extension has a match.
        expect(runFiles.length > 0).toBe(!paths.includes("bin/script"))
        // ast-grep walks the files in parallel: their order is not fixed.
        expect(
          matches
            .map((match) => relative(checkoutPath, String(match.file)))
            .sort(),
        ).toEqual(runFiles.sort())
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )
})

describe("structural search path containment", () => {
  it("rejects a requested path whose symlink target escapes the checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "structural-search-"))
    const checkoutPath = newCheckout()
    const outsidePath = join(root, "outside.ts")
    await mkdir(checkoutPath)
    await writeFile(outsidePath, "outside()")
    await symlink(outsidePath, join(checkoutPath, "escape.ts"))

    try {
      await expect(
        resolveStructuralSearchPaths(checkoutPath, [
          join(checkoutPath, "escape.ts"),
        ]),
      ).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // A committed sgconfig.yml can map "config" to a language, so ast-grep
  // would print .git/config and its clone token.
  it("refuses a requested path inside .git", async () => {
    const checkoutPath = newCheckout()
    await mkdir(join(checkoutPath, ".git"), { recursive: true })
    await writeFile(join(checkoutPath, ".git", "config"), "token\n")

    for (const path of [".git/config", ".git", ".Git/config"]) {
      await expect(
        resolveStructuralSearchPaths(checkoutPath, [path]),
      ).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  it("rejects an ast-grep result whose file resolves outside the checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "structural-search-"))
    const checkoutPath = newCheckout()
    const outsidePath = join(root, "outside.ts")
    const escapePath = join(checkoutPath, "escape.ts")
    await mkdir(checkoutPath)
    await writeFile(outsidePath, "outside()")
    await symlink(outsidePath, escapePath)
    stubSearchOutput(`${JSON.stringify({ file: escapePath })}\n`)

    try {
      await expect(
        runStructuralSearch({
          ...repo,
          checkoutPath,
          pattern: "$F()",
          paths: [checkoutPath],
          limit: 10,
        }),
      ).rejects.toThrow("Structural search path escapes checkout")
    } finally {
      vi.unstubAllGlobals()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("ignores an ast-grep config file from the checkout", async () => {
    const checkoutPath = newCheckout()
    await mkdir(checkoutPath)
    await writeFile(
      join(checkoutPath, "sgconfig.yml"),
      'languageGlobs:\n  python: ["notes.cfg"]\n',
    )
    await writeFile(join(checkoutPath, "notes.cfg"), "print(1)\n")
    await writeFile(join(checkoutPath, "main.py"), "print(2)\n")
    stubBunSpawnWithNode()

    try {
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "print($A)",
        lang: "python",
        paths: [checkoutPath],
        limit: 100,
      })

      const files = matches.map((match) =>
        relative(checkoutPath, String(match.file)),
      )
      expect(files).toEqual(["main.py"])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // A request that names a hidden file or folder, by path or by a glob,
  // searches it. A search of the whole checkout leaves hidden files out.
  it.each([
    { name: "a path", paths: [".github/workflows/ci.yaml"], globs: [] },
    { name: "a glob", paths: ["."], globs: [".github/**"] },
  ])(
    "searches a hidden file that the request names by $name",
    async ({ paths, globs }) => {
      const checkoutPath = newCheckout()
      await mkdir(join(checkoutPath, ".github", "workflows"), {
        recursive: true,
      })
      await writeFile(
        join(checkoutPath, ".github", "workflows", "ci.yaml"),
        "name: ci\n",
      )
      stubBunSpawnWithNode()

      try {
        const search = (request: { paths: string[]; globs: string[] }) =>
          runStructuralSearch({
            ...repo,
            checkoutPath,
            pattern: "name: $A",
            lang: "yaml",
            paths: request.paths.map((path) => join(checkoutPath, path)),
            globs: request.globs,
            limit: 100,
          })
        const files = (await search({ paths, globs })).map((match) =>
          relative(checkoutPath, String(match.file)),
        )
        const whole = await search({ paths: ["."], globs: [] })

        expect({ files, whole }).toEqual({
          files: [".github/workflows/ci.yaml"],
          whole: [],
        })
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  // A user glob is a whitelist override in ast-grep, so it skips the hidden
  // file check. With a committed sgconfig.yml that maps "config" to bash,
  // the glob "*" would print .git/config and its clone token.
  it("returns no match from .git when a user glob matches every file", async () => {
    const checkoutPath = newCheckout()
    await mkdir(checkoutPath)
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: checkoutPath, stdio: "ignore" })
    git("init", "-q")
    git(
      "remote",
      "add",
      "origin",
      "https://x-access-token:ghs_faketoken@example.com/demo.git",
    )
    await writeFile(
      join(checkoutPath, "sgconfig.yml"),
      'languageGlobs:\n  bash: ["config"]\n',
    )
    await writeFile(join(checkoutPath, "run.sh"), "echo hi\n")
    git("add", "-A")
    git(
      "-c",
      "user.email=a@example.com",
      "-c",
      "user.name=a",
      "commit",
      "-qm",
      "init",
    )
    stubBunSpawnWithNode()

    try {
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "echo $A",
        lang: "bash",
        globs: ["*"],
        paths: [checkoutPath],
        limit: 100,
      })

      const files = matches.map((match) => String(match.file))
      expect(files.some((file) => file.endsWith("run.sh"))).toBe(true)
      expect(files.filter((file) => file.includes(".git"))).toEqual([])
      expect(JSON.stringify(matches)).not.toContain("ghs_faketoken")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // Structural search must also remove a match in a nested .GIT directory,
  // because the "!.git" glob is case-sensitive.
  it("returns no match from .git or a nested .GIT when a user glob matches every file", async () => {
    const checkoutPath = newCheckout()
    await mkdir(join(checkoutPath, ".git", "hooks"), { recursive: true })
    await mkdir(join(checkoutPath, "sub", ".GIT"), { recursive: true })
    await writeFile(join(checkoutPath, ".git", "config"), "[core]\n")
    await writeFile(
      join(checkoutPath, ".git", "hooks", "check.sh"),
      "echo hi\n",
    )
    await writeFile(join(checkoutPath, "sub", ".GIT", "check.sh"), "echo hi\n")
    await writeFile(join(checkoutPath, "run.sh"), "echo hi\n")
    stubBunSpawnWithNode()

    try {
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "echo $A",
        lang: "bash",
        globs: ["*"],
        paths: [checkoutPath],
        limit: 100,
      })

      const files = matches.map((match) =>
        relative(checkoutPath, String(match.file)),
      )
      expect(files).toContain("run.sh")
      expect(files.filter((file) => /(^|\/)\.git(\/|$)/i.test(file))).toEqual(
        [],
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("a search of one metavariable", () => {
  it("searches only the paths and the globs of the request: the job filters the matches, not argv", async () => {
    const checkoutPath = newCheckout()
    await mkdir(join(checkoutPath, "in", "deep"), { recursive: true })
    await writeFile(join(checkoutPath, "in", "a.sh"), "echo a\n")
    await writeFile(join(checkoutPath, "in", "deep", "b.sh"), "echo b\n")
    await writeFile(join(checkoutPath, "out.sh"), "echo c\n")
    stubBunSpawnWithNode()
    try {
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "$A",
        lang: "bash",
        globs: ["**", "!in/deep/*.sh"],
        paths: [join(checkoutPath, "in")],
        limit: 1000,
      })
      expect(
        new Set(
          matches.map((match) => relative(checkoutPath, String(match.file))),
        ),
      ).toEqual(new Set(["in/a.sh"]))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("refuses a language that ast-grep does not name: it would be request text in argv", async () => {
    const checkoutPath = newCheckout()
    await mkdir(checkoutPath)
    await expect(
      runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "$A",
        lang: "org_secret",
        paths: [checkoutPath],
        limit: 10,
      }),
    ).rejects.toBeInstanceOf(StructuralSearchInputError)
  })

  // ast-grep takes aliases such as `js` and `py`, in any letter case.
  it.each([
    ["js", "javascript", "a.js"],
    ["Py", "python", "a.py"],
    ["yml", "yaml", "a.yml"],
  ])(
    "takes the alias %s of ast-grep, and gives ast-grep the name %s",
    async (alias, name, file) => {
      const checkoutPath = newCheckout()
      await mkdir(checkoutPath)
      // A match, so ast-grep exits with 0.
      await writeFile(join(checkoutPath, file), "x\n")
      const calls = stubBunSpawnWithNode()
      try {
        await runStructuralSearch({
          ...repo,
          checkoutPath,
          pattern: "$A",
          lang: alias,
          paths: [checkoutPath],
          limit: 10,
        })
        const argv = calls.flat()
        expect(argv[argv.indexOf("--lang") + 1]).toBe(name)
        expect(argv).not.toContain(alias)
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  it("searches the whole checkout with a language of ast-grep", async () => {
    const checkoutPath = newCheckout()
    await mkdir(join(checkoutPath, "in"), { recursive: true })
    await writeFile(join(checkoutPath, "in", "a.sh"), "echo a\n")
    await writeFile(join(checkoutPath, "out.sh"), "echo b\n")
    stubBunSpawnWithNode()
    try {
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "$A",
        lang: "bash",
        paths: [checkoutPath],
        limit: 1000,
      })
      expect(
        new Set(
          matches.map((match) => relative(checkoutPath, String(match.file))),
        ),
      ).toEqual(new Set(["in/a.sh", "out.sh"]))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // The requester chooses the name of the metavariable, and argv is
  // readable by each process (ADR-079, decision 7).
  it.each([
    ["$PRIVATE_NAME", "$A"],
    ["$$$PRIVATE_NAME", "$$$A"],
    ["$_PRIVATE_NAME", "$_A"],
    ["$$$", "$$$"],
  ])("puts %s into argv as %s", (pattern, fixed) => {
    const argv = buildAstGrepArgv({ pattern, rules: "rules.yml" })
    expect(argv[argv.indexOf("--pattern") + 1]).toBe(fixed)
    expect(argv.join(" ")).not.toContain("PRIVATE_NAME")
  })

  it.each([
    ["$PRIVATE_NAME", "single", "PRIVATE_NAME"],
    // The requested name is the fixed name: the capture stays.
    ["$A", "single", "A"],
  ])(
    "gives each match of %s the capture under the requested name",
    async (pattern, kind, name) => {
      const checkoutPath = newCheckout()
      await mkdir(checkoutPath)
      await writeFile(join(checkoutPath, "run.sh"), "echo there\n")
      const calls = stubBunSpawnWithNode()
      try {
        const matches = await runStructuralSearch({
          ...repo,
          checkoutPath,
          pattern,
          lang: "bash",
          paths: [checkoutPath],
          limit: 1,
        })
        expect(calls.flat().join(" ")).not.toContain("PRIVATE_NAME")
        expect(matches).toHaveLength(1)
        const captures = matches[0]?.["metaVariables"] as Record<
          string,
          Record<string, unknown>
        >
        expect(Object.keys(captures[kind] ?? {})).toEqual([name])
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )
})

describe("the globs and the paths of a search", () => {
  const files = {
    "src/keep.ts": "call(1)\n",
    "src/drop.ts": "call(2)\n",
    "src/a.js": "call(3)\n",
    "lib/b.js": "call(4)\n",
  }
  async function search(
    globs: string[],
    paths: string[] = ["."],
    tree: Record<string, string> = files,
  ) {
    const checkoutPath = newCheckout()
    for (const [path, text] of Object.entries(tree)) {
      await mkdir(dirname(join(checkoutPath, path)), { recursive: true })
      await writeFile(join(checkoutPath, path), text)
    }
    // A checkout is a git working tree: only then does ast-grep read its
    // .gitignore.
    execFileSync("git", ["init", "-q"], { cwd: checkoutPath, stdio: "ignore" })
    stubBunSpawnWithNode()
    try {
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "call($A)",
        globs,
        paths: paths.map((path) => join(checkoutPath, path)),
        limit: 1000,
      })
      return matches
        .map((match) => relative(checkoutPath, String(match.file)))
        .sort()
    } finally {
      vi.unstubAllGlobals()
    }
  }

  // As `--globs` did: the last glob that matches a file decides.
  it.each([
    [["!**/*.ts", "src/keep.ts"], ["src/keep.ts"]],
    [["src/**", "!**/*.ts"], ["src/a.js"]],
    [["!src/drop.ts"], ["lib/b.js", "src/a.js", "src/keep.ts"]],
    [
      ["**/*.ts", "!src/drop.ts", "lib/**"],
      ["lib/b.js", "src/keep.ts"],
    ],
  ])("with the globs %j, searches %j", async (globs, expected) => {
    expect(await search(globs)).toEqual(expected)
  })

  // `--globs` matched as .gitignore does: a glob with no slash matches a name
  // at any depth, a positive glob also reaches a file that .gitignore leaves
  // out, and a negative glob that matches a folder leaves out what it holds.
  it.each([
    [["dist/**"], ["dist/out.js"]],
    [["*.ts"], ["src/deep/x.ts"]],
    [["!*.js"], ["src/deep/x.ts"]],
    [
      ["**", "!deep"],
      ["dist/out.js", "src/a.js"],
    ],
    [
      ["**/*.js", "!src/**", "src/a.js"],
      ["dist/out.js", "src/a.js"],
    ],
  ])(
    "matches the globs %j as .gitignore does, and searches %j",
    async (globs, expected) => {
      expect(
        await search(globs, ["."], {
          ".gitignore": "dist/\n",
          "dist/out.js": "call(5)\n",
          "src/deep/x.ts": "call(6)\n",
          "src/a.js": "call(3)\n",
        }),
      ).toEqual(expected)
    },
  )

  // In a glob, `*` and `?` stop at a slash, as in .gitignore and `--globs`.
  it.each([
    [["src/*.ts"], ["src/a.ts"]],
    [["/src/deep?b.ts"], []],
    [
      ["**", "!src/*.ts"],
      ["lib/c.ts", "src/deep/b.ts"],
    ],
    [["!src/*.ts"], ["lib/c.ts", "src/deep/b.ts"]],
    [
      ["*.ts", "!lib/*.ts"],
      ["src/a.ts", "src/deep/b.ts"],
    ],
  ])(
    "matches a star of the globs %j in one folder, and searches %j",
    async (globs, expected) => {
      expect(
        await search(globs, ["."], {
          "src/a.ts": "call(1)\n",
          "src/deep/b.ts": "call(2)\n",
          "lib/c.ts": "call(3)\n",
        }),
      ).toEqual(expected)
    },
  )

  it("gives each match once when two positive globs match a file", async () => {
    expect(await search(["src/**", "**/*.ts"])).toEqual([
      "src/a.js",
      "src/drop.ts",
      "src/keep.ts",
    ])
  })

  it("keeps only the matches in the paths, also a file and a folder with a glob", async () => {
    expect(
      await search(["**/*.js", "**/*.ts"], ["src/keep.ts", "lib"]),
    ).toEqual(["lib/b.js", "src/keep.ts"])
  })

  it("gives the matches of the paths when the matches elsewhere would fill the match file", async () => {
    const checkoutPath = newCheckout()
    await mkdir(join(checkoutPath, "big"), { recursive: true })
    await mkdir(join(checkoutPath, "want"), { recursive: true })
    // Each line of the job output is a match; the matches of `big` alone are
    // more than the match file takes (64 MiB).
    const line = (file: string) =>
      `${JSON.stringify({ file, text: "x".repeat(1000) })}\n`
    const fake = mkdtempSync(join(tmpdir(), "fake-ast-grep-"))
    writeFileSync(
      join(fake, "ast-grep"),
      `#!/bin/sh
i=0
while [ $i -lt 70000 ]; do printf '%s' '${line("big/x.sh").trim()}'; echo; i=$((i + 1)); done
printf '%s\n' '${line("want/y.sh").trim()}'
`,
      { mode: 0o755 },
    )
    await writeFile(join(checkoutPath, "big", "x.sh"), "echo\n")
    await writeFile(join(checkoutPath, "want", "y.sh"), "echo\n")
    stubBunSpawnWithNode(fake)
    try {
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "echo $A",
        lang: "bash",
        paths: [join(checkoutPath, "want")],
        limit: 10,
      })
      expect(
        matches.map((match) => relative(checkoutPath, String(match.file))),
      ).toEqual(["want/y.sh"])
    } finally {
      vi.unstubAllGlobals()
      rmSync(fake, { recursive: true, force: true })
    }
  })

  // A positive glob makes `run` search hidden folders too. The `.git`
  // folders stay out in the job, before the match file is full.
  it("leaves the matches in a .git folder out in the job, so they cannot fill the match file", async () => {
    const checkoutPath = newCheckout()
    await mkdir(join(checkoutPath, "want"), { recursive: true })
    const line = (file: string) =>
      `${JSON.stringify({ file, text: "x".repeat(1000) })}\n`
    const fake = mkdtempSync(join(tmpdir(), "fake-ast-grep-"))
    writeFileSync(
      join(fake, "ast-grep"),
      `#!/bin/sh
i=0
while [ $i -lt 35000 ]; do printf '%s' '${line(".git/x.sh").trim()}'; echo; printf '%s' '${line("sub/.GIT/y.sh").trim()}'; echo; i=$((i + 1)); done
printf '%s\n' '${line("want/y.sh").trim()}'
`,
      { mode: 0o755 },
    )
    await writeFile(join(checkoutPath, "want", "y.sh"), "echo\n")
    stubBunSpawnWithNode(fake)
    try {
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "$A",
        lang: "bash",
        globs: ["**/*.sh"],
        paths: [checkoutPath],
        limit: 10,
      })
      expect(
        matches.map((match) => relative(checkoutPath, String(match.file))),
      ).toEqual(["want/y.sh"])
    } finally {
      vi.unstubAllGlobals()
      rmSync(fake, { recursive: true, force: true })
    }
  })

  it("gives the matches of the globs when the matches that a glob leaves out would fill the match file", async () => {
    const checkoutPath = newCheckout()
    await mkdir(join(checkoutPath, "big"), { recursive: true })
    await mkdir(join(checkoutPath, "want"), { recursive: true })
    // Each line of the job output is a match; the matches of `big` alone are
    // more than the match file takes (64 MiB).
    const line = (file: string) =>
      `${JSON.stringify({ file, text: "x".repeat(1000) })}\n`
    const fake = mkdtempSync(join(tmpdir(), "fake-ast-grep-"))
    writeFileSync(
      join(fake, "ast-grep"),
      `#!/bin/sh
i=0
while [ $i -lt 70000 ]; do printf '%s' '${line("big/x.sh").trim()}'; echo; i=$((i + 1)); done
printf '%s\n' '${line("want/y.sh").trim()}'
`,
      { mode: 0o755 },
    )
    await writeFile(join(checkoutPath, "big", "x.sh"), "echo\n")
    await writeFile(join(checkoutPath, "want", "y.sh"), "echo\n")
    stubBunSpawnWithNode(fake)
    try {
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "echo $A",
        lang: "bash",
        // `*` stops at a slash: ast-grep cannot leave these out itself.
        globs: ["**", "!big/*.sh"],
        paths: [checkoutPath],
        limit: 10,
      })
      expect(
        matches.map((match) => relative(checkoutPath, String(match.file))),
      ).toEqual(["want/y.sh"])
    } finally {
      vi.unstubAllGlobals()
      rmSync(fake, { recursive: true, force: true })
    }
  })

  it("gives the matches up to the limit when the matches that the globs keep fill the match file", async () => {
    const checkoutPath = newCheckout()
    await mkdir(join(checkoutPath, "big"), { recursive: true })
    await mkdir(join(checkoutPath, "want"), { recursive: true })
    // Each line of the job output is a match; the matches of `big` alone are
    // more than the match file takes (64 MiB).
    const line = (file: string) =>
      `${JSON.stringify({ file, text: "x".repeat(1000) })}\n`
    const fake = mkdtempSync(join(tmpdir(), "fake-ast-grep-"))
    writeFileSync(
      join(fake, "ast-grep"),
      `#!/bin/sh
i=0
while [ $i -lt 70000 ]; do printf '%s' '${line("big/x.sh").trim()}'; echo; i=$((i + 1)); done
printf '%s\n' '${line("want/y.sh").trim()}'
`,
      { mode: 0o755 },
    )
    await writeFile(join(checkoutPath, "big", "x.sh"), "echo\n")
    await writeFile(join(checkoutPath, "want", "y.sh"), "echo\n")
    stubBunSpawnWithNode(fake)
    try {
      const matches = await runStructuralSearch({
        ...repo,
        checkoutPath,
        pattern: "echo $A",
        lang: "bash",
        globs: ["big/**"],
        paths: [checkoutPath],
        limit: 10,
      })
      expect(
        matches.map((match) => relative(checkoutPath, String(match.file))),
      ).toEqual(Array.from({ length: 10 }, () => "big/x.sh"))
    } finally {
      vi.unstubAllGlobals()
      rmSync(fake, { recursive: true, force: true })
    }
  })
})
