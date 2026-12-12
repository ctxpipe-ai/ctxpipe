import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const BIN = join(PKG_ROOT, "bin", "ctxpipe.js")

/** A record file as `memory_save` of CLI 0.2.0 wrote it to `.ai/memory/<type>/<id>.md`. */
function record0200(fields: {
  id: string
  type: string
  title: string
  body: string
  concepts?: string[]
  files?: string[]
  extra?: string
}): string {
  const files = fields.files?.length
    ? `files:\n${fields.files.map((f) => `  - ${f}`).join("\n")}`
    : "files: []"
  return [
    "---",
    `id: ${fields.id}`,
    `type: ${fields.type}`,
    `concepts: [${(fields.concepts ?? []).join(", ")}]`,
    files,
    "createdAt: 2026-05-26T10:00:00.000Z",
    "updatedAt: 2026-05-27T10:00:00.000Z",
    ...(fields.extra ? [fields.extra] : []),
    "---",
    "",
    `# ${fields.title}`,
    "",
    fields.body,
    "",
  ].join("\n")
}

/** A repository that CLI 0.2.0 set up: a repo MCP entry and lesson and decision records. */
function legacyRepo(): { cwd: string; home: string; memory: string } {
  const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-mem-records-"))
  const home = mkdtempSync(join(tmpdir(), "ctxpipe-mem-records-home-"))
  const memory = join(cwd, ".ai", "memory")
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(memory, rel)), { recursive: true })
    writeFileSync(join(memory, rel), text)
  }
  write("README.md", "# Project memory\n")
  write(
    "lesson/prefer-pnpm.md",
    record0200({
      id: "prefer-pnpm",
      type: "lesson",
      title: "Prefer pnpm",
      body: "Run pnpm from the repo root.\n\n## Why\n\nThe lockfile is pnpm.",
      concepts: ["tooling", "pnpm"],
    }),
  )
  write(
    "lesson/no-env-toggles.md",
    record0200({
      id: "no-env-toggles",
      type: "lesson",
      title: "No env toggles",
      body: "Keep feature toggles in code.",
      files: ["apps/backend/src/env.ts"],
    }),
  )
  write(
    "decision/use-hono.md",
    record0200({
      id: "use-hono",
      type: "decision",
      title: "Use Hono | not Express",
      body: "We use Hono for the API.\n\n```md\n# not a heading\n```",
      concepts: ["api"],
    }),
  )
  writeFileSync(
    join(cwd, ".mcp.json"),
    `${JSON.stringify({
      mcpServers: {
        "ctxpipe-memory": {
          command: "npx",
          args: ["-y", "ctxpipe", "memory", "mcp"],
        },
      },
    })}\n`,
  )
  return { cwd, home, memory }
}

function runHook(cwd: string, home: string, command: "hook" | "mcp" = "hook") {
  const args = command === "hook" ? ["hook", "claude-session-start"] : ["mcp"]
  const input =
    command === "hook"
      ? JSON.stringify({ session_id: "s", cwd })
      : `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`
  return spawnSync(process.execPath, [BIN, "memory", ...args], {
    cwd: command === "hook" ? home : cwd,
    input,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, HOME: home, USERPROFILE: home },
  })
}

function runInit(cwd: string, home: string): string {
  return execFileSync(
    process.execPath,
    [BIN, "memory", "init", "--agents", "claude", "--non-interactive"],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        CTXPIPE_ORG_SLUG: "",
        CTXPIPE_ORG: "",
      },
    },
  )
}

function snapshot(...roots: string[]): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isSymbolicLink()) files[path] = `-> ${readlinkSync(path)}`
      else if (entry.isDirectory()) walk(path)
      else files[path] = readFileSync(path, "utf8")
    }
  }
  for (const root of roots) walk(root)
  return files
}

function expectCurrentLayout(memory: string): void {
  expect(existsSync(join(memory, "lesson"))).toBe(false)
  expect(existsSync(join(memory, "decision"))).toBe(false)

  const lessons = readFileSync(join(memory, "lessons-learned.md"), "utf8")
  expect(lessons.startsWith("# Lessons learned\n")).toBe(true)
  expect(lessons).toContain(
    [
      "### No env toggles",
      "- **Moved from:** .ai/memory/lesson/no-env-toggles.md",
      "- **Date:** 2026-05-26",
      "- **Source:** CLI 0.2.0 record `no-env-toggles`",
      "- **Files:** apps/backend/src/env.ts",
      "",
      "Keep feature toggles in code.",
    ].join("\n"),
  )
  expect(lessons).toContain(
    [
      "### Prefer pnpm",
      "- **Moved from:** .ai/memory/lesson/prefer-pnpm.md",
      "- **Date:** 2026-05-26",
      "- **Source:** CLI 0.2.0 record `prefer-pnpm`",
      "- **Concepts:** tooling, pnpm",
      "",
      "Run pnpm from the repo root.",
      "",
      // A heading of the record goes below the `###` title of its entry.
      "##### Why",
      "",
      "The lockfile is pnpm.",
    ].join("\n"),
  )
  expect(lessons.match(/Moved from/g)).toHaveLength(2)

  expect(readFileSync(join(memory, "decisions", "index.md"), "utf8")).toContain(
    "| [ADR-001](ADR-001-use-hono.md) | Use Hono \\| not Express | Accepted |\n",
  )
  expect(
    readFileSync(join(memory, "decisions", "ADR-001-use-hono.md"), "utf8"),
  ).toBe(
    [
      "# ADR-001: Use Hono | not Express",
      "",
      "**Status:** Accepted | **Date:** 2026-05-26 | **Tags:** api",
      "",
      "**Moved from:** .ai/memory/decision/use-hono.md (CLI 0.2.0 record `use-hono`)",
      "",
      "We use Hono for the API.",
      "",
      "```md",
      "# not a heading",
      "```",
      "",
    ].join("\n"),
  )
}

describe("a 0.2.0 repository moves its lesson and decision records into the current layout", () => {
  it.each(["hook", "mcp"] as const)(
    "`memory %s` moves each record once, and a second run changes nothing",
    (command) => {
      const { cwd, home, memory } = legacyRepo()

      const first = runHook(cwd, home, command)

      expect(first.status).toBe(0)
      expect(first.stdout).toBe("")
      expect(first.stderr.trim().split("\n")).toEqual([
        `ctxpipe: \`memory ${command}\` was removed in 0.3.0. Removed the 0.2.0 memory entries and wrote the capture hooks of this repository for Claude Code. Moved 2 lessons into lessons-learned.md and 1 decision into decisions/ from the 0.2.0 layout.`,
      ])
      expectCurrentLayout(memory)

      const before = snapshot(cwd, home)
      const second = runHook(cwd, home, command)

      expect(second.status).toBe(0)
      expect(second.stdout).toBe("")
      expect(second.stderr).toContain(
        "This setup has no 0.2.0 memory entry to repair.",
      )
      expect(snapshot(cwd, home)).toEqual(before)
    },
  )

  it("`memory init` moves each record once, and a second init changes nothing", () => {
    const { cwd, home, memory } = legacyRepo()

    runInit(cwd, home)

    expectCurrentLayout(memory)
    const before = snapshot(cwd, home)
    runInit(cwd, home)
    expect(snapshot(cwd, home)).toEqual(before)
  })

  it("moves the records also when no 0.2.0 entry is left", () => {
    const { cwd, home, memory } = legacyRepo()
    writeFileSync(join(cwd, ".mcp.json"), "{}\n")

    const result = runHook(cwd, home)

    expect(result.status).toBe(0)
    expect(result.stderr.trim().split("\n")).toEqual([
      "ctxpipe: `memory hook` was removed in 0.3.0. Moved 2 lessons into lessons-learned.md and 1 decision into decisions/ from the 0.2.0 layout.",
    ])
    expect(readFileSync(join(memory, "lessons-learned.md"), "utf8")).toContain(
      "### Prefer pnpm",
    )
    expect(existsSync(join(memory, "decisions", "ADR-001-use-hono.md"))).toBe(
      true,
    )
  })

  it("keeps a record that does not fit, says so on each run, and moves the others", () => {
    const { cwd, home, memory } = legacyRepo()
    const broken = "---\nid: broken\n  nested: yes\n---\n\n# Broken\n"
    writeFileSync(join(memory, "lesson", "broken.md"), broken)
    const conflict = record0200({
      id: "conflict",
      type: "decision",
      title: "Conflict",
      body: "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> branch",
    })
    writeFileSync(join(memory, "decision", "conflict.md"), conflict)
    const kept =
      "Kept 2 0.2.0 records that do not fit: .ai/memory/decision/conflict.md (merge conflict markers), .ai/memory/lesson/broken.md (the frontmatter does not parse). Fix them and run `npx ctxpipe memory init`."

    const first = runHook(cwd, home)

    expect(first.status).toBe(0)
    expect(first.stderr).toContain(
      "Moved 2 lessons into lessons-learned.md and 1 decision into decisions/ from the 0.2.0 layout.",
    )
    expect(first.stderr.trim().split("\n")).toHaveLength(1)
    expect(first.stderr.trim().endsWith(kept)).toBe(true)
    expect(readFileSync(join(memory, "lesson", "broken.md"), "utf8")).toBe(
      broken,
    )
    expect(readFileSync(join(memory, "decision", "conflict.md"), "utf8")).toBe(
      conflict,
    )
    expect(readdirSync(join(memory, "lesson"))).toEqual(["broken.md"])

    const before = snapshot(cwd, home)
    const second = runHook(cwd, home)
    expect(second.stderr.trim()).toBe(
      `ctxpipe: \`memory hook\` was removed in 0.3.0. This setup has no 0.2.0 memory entry to repair. ${kept}`,
    )
    expect(snapshot(cwd, home)).toEqual(before)
  })

  it("does not copy the target of a record symlink into the repository", () => {
    const { cwd, home, memory } = legacyRepo()
    const outside = mkdtempSync(join(tmpdir(), "ctxpipe-mem-records-outside-"))
    writeFileSync(
      join(outside, "secret.md"),
      record0200({
        id: "secret",
        type: "lesson",
        title: "Secret",
        body: "TOKEN=do-not-copy",
      }),
    )
    symlinkSync(join(outside, "secret.md"), join(memory, "lesson", "secret.md"))

    const result = runHook(cwd, home)

    expect(result.status).toBe(0)
    expect(result.stderr).toContain(
      "Kept 1 0.2.0 record that does not fit: .ai/memory/lesson/secret.md (goes through a symlink).",
    )
    for (const [path, text] of Object.entries(snapshot(cwd))) {
      expect(text, path).not.toContain("do-not-copy")
    }
    expect(readlinkSync(join(memory, "lesson", "secret.md"))).toBe(
      join(outside, "secret.md"),
    )
  })

  it("keeps a record symlink that has no target, and moves the others", () => {
    const { cwd, home, memory } = legacyRepo()
    symlinkSync(join(cwd, "missing.md"), join(memory, "lesson", "dangling.md"))

    const result = runHook(cwd, home)

    expect(result.status).toBe(0)
    expect(result.stderr.trim().split("\n")).toHaveLength(1)
    expect(result.stderr).toContain(
      "Moved 2 lessons into lessons-learned.md and 1 decision into decisions/ from the 0.2.0 layout. Kept 1 0.2.0 record that does not fit: .ai/memory/lesson/dangling.md (goes through a symlink).",
    )
    expect(readdirSync(join(memory, "lesson"))).toEqual(["dangling.md"])
  })

  it("`memory init` does not move a record through a symlinked lessons-learned.md", () => {
    const { cwd, home, memory } = legacyRepo()
    const outside = mkdtempSync(join(tmpdir(), "ctxpipe-mem-records-target-"))
    writeFileSync(join(outside, "lessons.md"), "# Elsewhere\n")
    symlinkSync(join(outside, "lessons.md"), join(memory, "lessons-learned.md"))
    const before = snapshot(cwd, home, outside)

    expect(() => runInit(cwd, home)).toThrow(
      /\.ai\/memory\/lessons-learned\.md goes through a symlink/,
    )
    expect(snapshot(cwd, home, outside)).toEqual(before)
  })

  it("does not add a lesson twice when an earlier run stopped before it removed the old file", () => {
    const { cwd, home, memory } = legacyRepo()
    runHook(cwd, home)
    const lessons = readFileSync(join(memory, "lessons-learned.md"), "utf8")
    const adr = readFileSync(
      join(memory, "decisions", "ADR-001-use-hono.md"),
      "utf8",
    )
    // Put the old files back, as a run that stopped after its writes leaves them.
    const { memory: fresh } = legacyRepo()
    for (const rel of [
      "lesson/prefer-pnpm.md",
      "lesson/no-env-toggles.md",
      "decision/use-hono.md",
    ]) {
      mkdirSync(dirname(join(memory, rel)), { recursive: true })
      writeFileSync(join(memory, rel), readFileSync(join(fresh, rel)))
    }

    runHook(cwd, home)

    expect(readFileSync(join(memory, "lessons-learned.md"), "utf8")).toBe(
      lessons,
    )
    expect(readdirSync(join(memory, "decisions")).sort()).toEqual([
      "ADR-001-use-hono.md",
      "index.md",
    ])
    expect(
      readFileSync(join(memory, "decisions", "ADR-001-use-hono.md"), "utf8"),
    ).toBe(adr)
    expect(
      readFileSync(join(memory, "decisions", "index.md"), "utf8").match(
        /ADR-001/g,
      ),
    ).toHaveLength(2)
    expect(existsSync(join(memory, "lesson"))).toBe(false)
    expect(existsSync(join(memory, "decision"))).toBe(false)
  })

  it("does not move a record again that an older CLI moved with an HTML comment", () => {
    const { cwd, home, memory } = legacyRepo()
    runHook(cwd, home)
    // CLI 0.5.x and older named the record in an HTML comment.
    const toLegacy = (path: string) =>
      writeFileSync(
        path,
        readFileSync(path, "utf8")
          .replace(
            /^- \*\*Moved from:\*\* (\S+)$/gm,
            "<!-- ctxpipe: moved from $1 -->",
          )
          .replace(
            /^\*\*Moved from:\*\* (\S+) (.*)$/gm,
            "<!-- ctxpipe: moved from $1 $2 -->",
          ),
      )
    toLegacy(join(memory, "lessons-learned.md"))
    toLegacy(join(memory, "decisions", "ADR-001-use-hono.md"))
    const lessons = readFileSync(join(memory, "lessons-learned.md"), "utf8")
    expect(lessons).toContain("<!-- ctxpipe: moved from")
    const { memory: fresh } = legacyRepo()
    for (const rel of ["lesson/prefer-pnpm.md", "decision/use-hono.md"]) {
      mkdirSync(dirname(join(memory, rel)), { recursive: true })
      writeFileSync(join(memory, rel), readFileSync(join(fresh, rel)))
    }

    runHook(cwd, home)

    expect(readFileSync(join(memory, "lessons-learned.md"), "utf8")).toBe(
      lessons,
    )
    expect(readdirSync(join(memory, "decisions")).sort()).toEqual([
      "ADR-001-use-hono.md",
      "index.md",
    ])
  })

  it("numbers a moved decision after the ADRs that exist", () => {
    const { cwd, home, memory } = legacyRepo()
    mkdirSync(join(memory, "decisions"), { recursive: true })
    writeFileSync(join(memory, "decisions", "ADR-007-old.md"), "# ADR-007\n")

    runHook(cwd, home)

    expect(existsSync(join(memory, "decisions", "ADR-008-use-hono.md"))).toBe(
      true,
    )
  })

  it("`memory doctor` reports the 0.2.0 layout and names the command that fixes it", () => {
    const { cwd, home } = legacyRepo()
    execFileSync("git", ["init", "-q"], { cwd })
    const doctor = () =>
      (
        JSON.parse(
          execFileSync(process.execPath, [BIN, "memory", "doctor", "--json"], {
            cwd,
            encoding: "utf8",
            env: { ...process.env, HOME: home },
          }),
        ) as { checks: Array<{ name: string; status: string; detail: string }> }
      ).checks.find((c) => c.name === "layout")

    expect(doctor()).toEqual({
      name: "layout",
      status: "warn",
      detail:
        "0.2.0 records in .ai/memory/decision/ (1), .ai/memory/lesson/ (2) — run `npx -y ctxpipe memory init` to move them into lessons-learned.md and decisions/",
    })

    runInit(cwd, home)

    expect(doctor()).toEqual({
      name: "layout",
      status: "ok",
      detail: "no 0.2.0 record folders",
    })
  })
})
