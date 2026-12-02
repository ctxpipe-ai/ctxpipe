import { execFileSync, spawn, spawnSync } from "node:child_process"
import {
  closeSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { Readable } from "node:stream"

import { describe, expect, it, vi } from "vitest"

import { withGitNetworkCommand } from "../indexing/indexerProcessSemaphore.js"
import {
  buildAstGrepArgv,
  resolveStructuralSearchPaths,
  runStructuralSearch,
} from "./structuralSearch.js"

// Vitest runs in Node, so give runStructuralSearch a Bun.spawn that starts
// the real ast-grep binary. It records the argv of each call. Bun gives a
// child its stdin bytes as a file (a memfd), which `/dev/stdin` can open;
// Node gives a socket, which it cannot. So the stub gives a file too.
function stubBunSpawnWithNode(): string[][] {
  const calls: string[][] = []
  vi.stubGlobal("Bun", {
    spawn: (
      argv: string[],
      options: { cwd: string; stdin?: Uint8Array | "ignore" },
    ) => {
      calls.push(argv)
      const input = join(
        mkdtempSync(join(tmpdir(), "structural-search-stdin-")),
        "stdin",
      )
      writeFileSync(
        input,
        options.stdin instanceof Uint8Array ? options.stdin : new Uint8Array(),
      )
      const stdin = openSync(input, "r")
      const child = spawn(argv[0] as string, argv.slice(1), {
        cwd: options.cwd,
        stdio: [stdin, "pipe", "pipe"],
      })
      closeSync(stdin)
      rmSync(dirname(input), { recursive: true, force: true })
      return {
        stdout: Readable.toWeb(child.stdout as Readable),
        stderr: Readable.toWeb(child.stderr as Readable),
        exited: new Promise((done) => child.on("close", done)),
      }
    },
  })
  return calls
}

describe("buildAstGrepArgv", () => {
  it("builds an ast-grep argv without shell interpretation", () => {
    const argv = buildAstGrepArgv({
      pattern: "$CALL($ARG); rm -rf /",
      lang: "typescript",
      globs: ["src/**/*.ts", "!**/*.test.ts"],
      paths: ["src", "packages/api"],
    })

    expect(argv).toEqual([
      "ast-grep",
      "scan",
      "--config",
      "/dev/null",
      "--rule",
      "/dev/stdin",
      "--json=stream",
      "--globs",
      "src/**/*.ts",
      "--globs",
      "!**/*.test.ts",
      "--globs",
      "!.git",
      "--",
      "src",
      "packages/api",
    ])
    expect(argv[0]).not.toBe("sg")
  })
})

describe("runStructuralSearch", () => {
  // git gives the remote URL to its HTTPS helper in argv, and a search reads
  // repository files like a job (ADR-079, decision 7).
  it("starts ast-grep only when no git network command runs", async () => {
    const checkoutPath = await realpath(
      await mkdtemp(join(tmpdir(), "structural-search-lock-")),
    )
    await writeFile(join(checkoutPath, "a.py"), "call(1)\n")
    const calls = stubBunSpawnWithNode()
    let endFetch!: () => void
    const fetch = withGitNetworkCommand(
      () => new Promise<void>((done) => (endFetch = done)),
    )
    try {
      const search = runStructuralSearch({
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
  it("gives ast-grep no pattern and no org or repository id in argv", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "structural-search-")),
    )
    const checkoutPath = join(
      root,
      "org_argvtrap",
      "repo_argvtrap",
      "checkouts",
      "default",
    )
    await mkdir(join(checkoutPath, "src"), { recursive: true })
    await writeFile(join(checkoutPath, "src", "a.py"), "secret_call(1)\n")
    const calls = stubBunSpawnWithNode()

    try {
      for (const lang of ["python", undefined]) {
        const matches = await runStructuralSearch({
          checkoutPath,
          pattern: "secret_call($A)",
          lang,
          globs: ["src/**"],
          paths: [join(checkoutPath, "src")],
          limit: 10,
        })
        expect(
          matches.map((match) => relative(checkoutPath, String(match.file))),
          String(lang),
        ).toEqual(["src/a.py"])
      }
      expect(calls.length).toBeGreaterThan(2)
      for (const part of calls.flat()) {
        expect(part).not.toContain("secret_call")
        expect(part).not.toContain("org_argvtrap")
        expect(part).not.toContain("repo_argvtrap")
      }
    } finally {
      vi.unstubAllGlobals()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("searches each language where the pattern parses when no language is given, and returns the fields of a run match", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "structural-search-")),
    )
    const checkoutPath = join(root, "checkout")
    await mkdir(checkoutPath)
    await writeFile(join(checkoutPath, "main.py"), "def a(x):\n    print(x)\n")
    await writeFile(join(checkoutPath, "main.js"), "function a(x) {}\n")
    await writeFile(join(checkoutPath, "main.css"), "a { color: red }\n")
    stubBunSpawnWithNode()

    try {
      // The pattern parses in Python only; in JavaScript it is two nodes.
      const matches = await runStructuralSearch({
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
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("the pattern check without a language", () => {
  it("fails the search when a check fails for another reason than a pattern that does not parse", async () => {
    // A check that ast-grep cannot run, for example after a kill.
    vi.stubGlobal("Bun", {
      spawn: vi.fn(() => ({
        stdout: new Response("").body,
        stderr: new Response("killed").body,
        exited: Promise.resolve(137),
      })),
    })

    try {
      await expect(
        runStructuralSearch({
          checkoutPath: tmpdir(),
          pattern: "f($A)",
          paths: [tmpdir()],
          limit: 10,
        }),
      ).rejects.toThrow(/exit code 137 when it checked the pattern/)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("a pattern of one metavariable", () => {
  // The requester chooses the name of the metavariable, and argv is
  // readable by each process (ADR-079, decision 7).
  it.each([
    ["$PRIVATE_NAME", "$A"],
    ["$$$PRIVATE_NAME", "$$$A"],
    ["$_PRIVATE_NAME", "$_A"],
    ["$$$", "$$$"],
  ])("puts %s into argv as %s", (pattern, fixed) => {
    const argv = buildAstGrepArgv({ pattern, paths: ["."] })
    expect(argv[argv.indexOf("--pattern") + 1]).toBe(fixed)
    expect(argv.join(" ")).not.toContain("PRIVATE_NAME")
  })

  it("gives each match the capture under the requested name", async () => {
    const checkoutPath = await realpath(
      await mkdtemp(join(tmpdir(), "structural-search-name-")),
    )
    await writeFile(join(checkoutPath, "run.sh"), "echo there\n")
    const calls = stubBunSpawnWithNode()
    try {
      const matches = await runStructuralSearch({
        checkoutPath,
        pattern: "$PRIVATE_NAME",
        lang: "bash",
        paths: [join(checkoutPath, "run.sh")],
        limit: 1,
      })
      expect(calls.flat().join(" ")).not.toContain("PRIVATE_NAME")
      expect(matches).toHaveLength(1)
      const captures = matches[0]?.["metaVariables"] as {
        single: Record<string, unknown>
      }
      expect(Object.keys(captures.single)).toEqual(["PRIVATE_NAME"])
    } finally {
      vi.unstubAllGlobals()
      await rm(checkoutPath, { recursive: true, force: true })
    }
  })
})

describe("the job side of the network lock", () => {
  it("stays held until ast-grep has ended, also when a match cannot be read", async () => {
    const checkoutPath = await realpath(
      await mkdtemp(join(tmpdir(), "structural-search-held-")),
    )
    await writeFile(join(checkoutPath, "a.py"), "call(1)\n")
    let ended = false
    let end!: (code: number) => void
    vi.stubGlobal("Bun", {
      spawn: () => ({
        // Not a JSON object: reading the match fails at once.
        stdout: Readable.toWeb(Readable.from(["[1]\n"])),
        stderr: Readable.toWeb(Readable.from([])),
        exited: new Promise<number>((done) => (end = done)),
        kill: () => {
          ended = true
          end(137)
        },
      }),
    })
    try {
      const search = runStructuralSearch({
        checkoutPath,
        pattern: "call($A)",
        lang: "python",
        paths: [checkoutPath],
        limit: 10,
      }).catch((error: unknown) => error)
      await new Promise((done) => setTimeout(done, 20))
      const seen: boolean[] = []
      const fetch = withGitNetworkCommand(async () => {
        seen.push(ended)
      })
      expect(await search).toBeInstanceOf(Error)
      await fetch
      expect(seen).toEqual([true])
    } finally {
      vi.unstubAllGlobals()
      await rm(checkoutPath, { recursive: true, force: true })
    }
  })
})

describe("runStructuralSearch and ast-grep run", () => {
  // `scan` with a rule on stdin replaces `run --pattern`; each search finds
  // the files that `run` finds. With a language, neither searches a file
  // whose name has no extension of that language, also when it is named. A
  // pattern of one metavariable, which `scan` refuses, still goes to `run`.
  it.each([
    { pattern: "echo $A", lang: "bash", paths: ["bin/script"] },
    { pattern: "echo $A", lang: "bash", paths: ["."] },
    { pattern: "echo $A", lang: undefined, paths: ["."] },
    { pattern: "$A", lang: "bash", paths: ["run.sh"] },
    { pattern: "$A", lang: undefined, paths: ["run.sh"] },
    { pattern: "String $F() => $E;", lang: undefined, paths: ["main.dart"] },
  ])(
    "finds the files of ast-grep run: $pattern $lang $paths",
    async ({ pattern, lang, paths }) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "structural-search-")),
      )
      const checkoutPath = join(root, "checkout")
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
          checkoutPath,
          pattern,
          lang,
          paths: paths.map((path) => join(checkoutPath, path)),
          limit: 1000,
        })

        // Each case but the file with no extension has a match.
        expect(runFiles.length > 0).toBe(!paths.includes("bin/script"))
        expect(
          matches.map((match) => relative(checkoutPath, String(match.file))),
        ).toEqual(runFiles)
      } finally {
        vi.unstubAllGlobals()
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})

describe("structural search path containment", () => {
  it("rejects a requested path whose symlink target escapes the checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "structural-search-"))
    const checkoutPath = join(root, "checkout")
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
    const root = await mkdtemp(join(tmpdir(), "structural-search-"))
    const checkoutPath = join(root, "checkout")
    await mkdir(join(checkoutPath, ".git"), { recursive: true })
    await writeFile(join(checkoutPath, ".git", "config"), "token\n")

    try {
      for (const path of [".git/config", ".git", ".Git/config"]) {
        await expect(
          resolveStructuralSearchPaths(checkoutPath, [path]),
        ).rejects.toMatchObject({ code: "ENOENT" })
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("rejects an ast-grep result whose file resolves outside the checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "structural-search-"))
    const checkoutPath = join(root, "checkout")
    const outsidePath = join(root, "outside.ts")
    const escapePath = join(checkoutPath, "escape.ts")
    await mkdir(checkoutPath)
    await writeFile(outsidePath, "outside()")
    await symlink(outsidePath, escapePath)
    vi.stubGlobal("Bun", {
      spawn: vi.fn(() => ({
        stdout: new Response(`${JSON.stringify({ file: escapePath })}\n`).body,
        stderr: new Response("").body,
        exited: Promise.resolve(0),
        kill: vi.fn(),
      })),
    })

    try {
      await expect(
        runStructuralSearch({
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
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "structural-search-")),
    )
    const checkoutPath = join(root, "checkout")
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
      await rm(root, { recursive: true, force: true })
    }
  })

  // A user glob is a whitelist override in ast-grep, so it skips the hidden
  // file check. With a committed sgconfig.yml that maps "config" to bash,
  // the glob "*" would print .git/config and its clone token.
  it("returns no match from .git when a user glob matches every file", async () => {
    const root = await mkdtemp(join(tmpdir(), "structural-search-"))
    const checkoutPath = join(root, "checkout")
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
      await rm(root, { recursive: true, force: true })
    }
  })

  // Structural search must also remove a match in a nested .GIT directory,
  // because the "!.git" glob is case-sensitive.
  it("returns no match from .git or a nested .GIT when a user glob matches every file", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "structural-search-")),
    )
    const checkoutPath = join(root, "checkout")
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
      await rm(root, { recursive: true, force: true })
    }
  })
})
