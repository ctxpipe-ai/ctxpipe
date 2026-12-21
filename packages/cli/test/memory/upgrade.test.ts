import { execFileSync } from "node:child_process"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { applyOperation, operationChanges } from "../../src/fs-operations.js"
import { createOperationContext } from "../../src/mcp/mcp-operations.js"
import { installedHosts } from "../../src/memory/harness.js"
import { buildMemoryUpgradeOperations } from "../../src/memory/upgrade.js"

// A user who set up the memory kit with an older CLI runs `memory init` again
// and gets the current layout (CTX-1869). Each fixture holds the files that a
// published CLI wrote, as JSON, so that no agent host reads them as its own
// files in this repository.

const HERE = dirname(fileURLToPath(import.meta.url))
const BIN = join(HERE, "..", "..", "bin", "ctxpipe.js")
const LAYOUTS = join(HERE, "fixtures", "layouts")
const AGENTS = "codex,claude,cursor,opencode,vscode"
const OLD_LOG_LINES = ".ai/memory/active-context.md\n.ai/memory/progress.md\n"

type Layout = {
  cli: string
  scope: "repo" | "user"
  files: Record<string, string>
}

function freshRoots(name: string): { root: string; cwd: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), `ctxpipe-upgrade-${name}-`))
  const cwd = join(root, "repo")
  const home = join(root, "home")
  mkdirSync(cwd)
  mkdirSync(home)
  git(cwd, "init", "-q")
  return { root, cwd, home }
}

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    "git",
    ["-c", "user.email=agent@example.com", "-c", "user.name=agent", ...args],
    { cwd, stdio: "pipe" },
  )
}

function commitAll(cwd: string, message: string): void {
  git(cwd, "add", "-A")
  git(cwd, "commit", "-q", "--allow-empty", "-m", message)
}

function ctxpipe(cwd: string, home: string, args: string[]): string {
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: home, CTXPIPE_ORG_SLUG: "", CTXPIPE_ORG: "" },
  })
}

function init(cwd: string, home: string, scope: string): void {
  ctxpipe(cwd, home, [
    "memory",
    "init",
    "--agents",
    AGENTS,
    "--scope",
    scope,
    "--non-interactive",
  ])
}

type Check = { name: string; status: string; detail: string }

function doctorChecks(cwd: string, home: string): Check[] {
  return (
    JSON.parse(ctxpipe(cwd, home, ["memory", "doctor", "--json"])) as {
      checks: Check[]
    }
  ).checks
}

/** Each file and link under `root` (not `.git`): a file as its text, a link as its target. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === ".git") continue
      const path = join(dir, entry)
      const rel = path.slice(root.length + 1)
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) out[rel] = `link -> ${readlinkSync(path)}`
      else if (stat.isDirectory()) walk(path)
      else out[rel] = readFileSync(path, "utf8")
    }
  }
  walk(root)
  return out
}

/** A repository and a home directory with the files of `layout`, committed. */
function setUp(name: string, layout: Layout) {
  const old = freshRoots(name)
  for (const [rel, text] of Object.entries(layout.files)) {
    mkdirSync(dirname(join(old.root, rel)), { recursive: true })
    writeFileSync(join(old.root, rel), text)
  }
  commitAll(old.cwd, `set up with ${layout.cli}`)
  return old
}

function layoutOf(name: string): Layout {
  return JSON.parse(
    readFileSync(join(LAYOUTS, `${name}.json`), "utf8"),
  ) as Layout
}

const layouts = readdirSync(LAYOUTS)
  .filter((name) => name.endsWith(".json"))
  .map((file) => {
    const name = file.replace(/\.json$/, "")
    return { name, layout: layoutOf(name) }
  })

describe("memory init upgrades the layout of an older CLI", () => {
  it.each(layouts)(
    "$name: the upgrade matches a fresh install, and doctor passes",
    ({ name, layout }) => {
      const old = setUp(name, layout)

      // Before the upgrade, doctor names the one command that does it. The
      // 0.2.0 CLI wrote a memory MCP entry for four of the hosts.
      const agents =
        layout.cli === "ctxpipe@0.2.0"
          ? "claude,cursor,opencode,vscode"
          : AGENTS
      const before = doctorChecks(old.cwd, old.home)
      expect(before.find((check) => check.name === "setup")).toEqual({
        name: "setup",
        status: "warn",
        detail: `older than this CLI — run \`npx -y ctxpipe memory init --agents ${agents} --scope ${layout.scope}\``,
      })

      init(old.cwd, old.home, layout.scope)
      const fresh = freshRoots(`${name}-fresh`)
      init(fresh.cwd, fresh.home, layout.scope)

      // One difference: a 0.3.0 to 0.5.1 .gitignore keeps its lines for the
      // old private logs, which a teammate's clone can still hold.
      const upgraded = tree(old.root)
      const gitignore = upgraded["repo/.gitignore"]
      if (gitignore?.includes(OLD_LOG_LINES)) {
        upgraded["repo/.gitignore"] = gitignore.replace(OLD_LOG_LINES, "")
      }
      expect(upgraded).toEqual(tree(fresh.root))

      commitAll(old.cwd, "upgrade the memory kit")
      // A user-scope install changes no repository file, so the host memory
      // setting of the repository stays not set (CTX-1851).
      expect(
        doctorChecks(old.cwd, old.home).filter(
          (check) =>
            check.status !== "ok" &&
            !(layout.scope === "user" && check.name === "host-memory"),
        ),
      ).toEqual([])
    },
    // Each case runs memory init two times and memory doctor two times.
    20_000,
  )
})

// Init also turns off the host's own memory in the Codex config (CTX-1851).
const HOST_MEMORY_OFF = "\n[features]\nmemories = false\n"

describe("the upgrade keeps what a person changed", () => {
  it.each(["0.3.0-repo", "0.5.1-repo"])(
    "%s: replaces the fenced Codex hook block with our plain entries, and keeps each other line",
    (name) => {
      const old = setUp(`codex-fence-${name}`, layoutOf(name))
      const config = join(old.cwd, ".codex", "config.toml")
      const block = readFileSync(config, "utf8").trimEnd()
      const before = 'model = "gpt"\n\n'
      const after =
        '\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "our-own-stop"\n'
      writeFileSync(config, `${before}${block}${after}`)
      commitAll(old.cwd, "own config around the block")

      init(old.cwd, old.home, "repo")

      expect(readFileSync(config, "utf8")).toBe(
        `${before}[[hooks.UserPromptSubmit]]\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "npx -y ctxpipe memory capture observe --host codex --event UserPromptSubmit"\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "npx -y ctxpipe memory capture observe --host codex --event Stop"${after}${HOST_MEMORY_OFF}`,
      )
    },
  )

  it("finds our Codex entry by its command, rewrites only that line, adds the missing reply hook, removes our session-start hook, and a second run changes nothing", () => {
    const repo = freshRoots("codex-rerun")
    const config = join(repo.cwd, ".codex", "config.toml")
    mkdirSync(dirname(config), { recursive: true })
    const own =
      '[[hooks.UserPromptSubmit]]\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "our-own-hook"\n'
    // A pinned version of our command, with a key that the person added.
    // Our session-start hook of an older init, in a group with a hook of the
    // person, and in a group of its own (CTX-2224). A comment after it stays.
    const ownStart =
      '[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "our-own-start"\n'
    const ourStart = (pin: string) =>
      `[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "npx -y ctxpipe${pin} memory capture observe --host codex --event SessionStart"\n`
    writeFileSync(
      config,
      `${own}\n${ownStart}${ourStart("@0.5.1")}\n# A note of the person.\n[[hooks.UserPromptSubmit]]\nmatcher = ""\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "npx -y ctxpipe@0.5.1 memory capture observe --host codex --event UserPromptSubmit"\ntimeout = 10\n\n[[hooks.SessionStart]]\nmatcher = "startup"\n${ourStart("")}`,
    )
    init(repo.cwd, repo.home, "repo")
    const once = readFileSync(config, "utf8")
    init(repo.cwd, repo.home, "repo")

    expect(once).toBe(
      `${own}\n${ownStart}\n# A note of the person.\n[[hooks.UserPromptSubmit]]\nmatcher = ""\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "npx -y ctxpipe memory capture observe --host codex --event UserPromptSubmit"\ntimeout = 10\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "npx -y ctxpipe memory capture observe --host codex --event Stop"\n${HOST_MEMORY_OFF}`,
    )
    expect(readFileSync(config, "utf8")).toBe(once)
  })

  it("removes our older Codex session-start hook also when another capture hook stays", () => {
    const repo = freshRoots("codex-foreign")
    const config = join(repo.cwd, ".codex", "config.toml")
    mkdirSync(dirname(config), { recursive: true })
    // A capture hook of the person, through a wrapper of their own.
    const foreign =
      '[[hooks.UserPromptSubmit]]\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "./wrap.sh memory capture observe --host codex"\n'
    writeFileSync(
      config,
      `${foreign}\n[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "npx -y ctxpipe memory capture observe --host codex --event SessionStart"\n`,
    )
    init(repo.cwd, repo.home, "repo")
    const text = readFileSync(config, "utf8")
    expect(text).toContain(foreign)
    expect(text).not.toContain("SessionStart")
    // Init adds no capture hook of ours beside the other one.
    expect(text).not.toContain("npx -y ctxpipe memory capture")
  })

  it.each(["0.3.0-repo", "0.5.1-repo"])(
    "%s: replaces the fenced AGENTS.md block with the plain section, and keeps each other line",
    (name) => {
      const old = setUp(`fence-${name}`, layoutOf(name))
      const agentsMd = join(old.cwd, "AGENTS.md")
      const block = readFileSync(agentsMd, "utf8").trimEnd()
      const before = "# Our repo\n\nOur rule.\n\n"
      const after = "\nOur text after the block.\n\n## Our section\n\nMore.\n"
      writeFileSync(agentsMd, `${before}${block}${after}`)
      commitAll(old.cwd, "own text around the block")
      const fresh = freshRoots(`fence-${name}-fresh`)
      init(fresh.cwd, fresh.home, "repo")
      const section = readFileSync(
        join(fresh.cwd, "AGENTS.md"),
        "utf8",
      ).trimEnd()

      init(old.cwd, old.home, "repo")

      // The line right after the fence gets a blank line before it, so that
      // it does not join the paragraph of the section.
      expect(readFileSync(agentsMd, "utf8")).toBe(
        `${before}${section}\n${after}`,
      )
    },
  )

  it("rewrites only the heading and the paragraph of the section, and a second run changes nothing", () => {
    const repo = freshRoots("section-rerun")
    const agentsMd = join(repo.cwd, "AGENTS.md")
    writeFileSync(
      agentsMd,
      "# Our repo\n\n## Local memory (ctxpipe)\n\nBefore a non-trivial task, list the rules of this repository with\nan old second line.\n\nOur own paragraph.\n",
    )
    init(repo.cwd, repo.home, "repo")
    const once = readFileSync(agentsMd, "utf8")
    init(repo.cwd, repo.home, "repo")

    expect(once).toMatch(
      /^# Our repo\n\n## Local memory \(ctxpipe\)\n\nBefore a non-trivial task[^]*It holds the memory instructions\.\nWhen the person states a lasting rule[^]*Do not write a personal rule in this way\.\n\nOur own paragraph\.\n$/,
    )
    expect(readFileSync(agentsMd, "utf8")).toBe(once)
  })

  it("keeps one section when an older CLI added a fenced block next to the plain one", () => {
    const repo = freshRoots("two-sections")
    init(repo.cwd, repo.home, "repo")
    const agentsMd = join(repo.cwd, "AGENTS.md")
    const current = readFileSync(agentsMd, "utf8")
    const fenced = layoutOf("0.5.1-repo").files["repo/AGENTS.md"]
    writeFileSync(agentsMd, `# Our repo\n\n${current}\n${fenced}`)

    init(repo.cwd, repo.home, "repo")

    expect(readFileSync(agentsMd, "utf8")).toBe(`# Our repo\n\n${current}`)
  })

  it("removes a lone old comment line, and keeps the text around it", () => {
    const repo = freshRoots("lone-marker")
    const agentsMd = join(repo.cwd, "AGENTS.md")
    const fenced = layoutOf("0.5.1-repo").files["repo/AGENTS.md"] ?? ""
    const withoutEnd = fenced.replace(
      "<!-- END ctxpipe-memory-capture -->\n",
      "",
    )
    writeFileSync(
      agentsMd,
      `# Our repo\n\n${withoutEnd}\n## Ours\n\nOur text.\n`,
    )

    init(repo.cwd, repo.home, "repo")

    const text = readFileSync(agentsMd, "utf8")
    expect(text).not.toContain("<!--")
    expect(text.startsWith("# Our repo\n\n## Local memory (ctxpipe)\n")).toBe(
      true,
    )
    expect(text.endsWith("\n## Ours\n\nOur text.\n")).toBe(true)
  })

  it("keeps a person's text under the heading when the pointer is gone", () => {
    const repo = freshRoots("no-pointer")
    const agentsMd = join(repo.cwd, "AGENTS.md")
    writeFileSync(agentsMd, "## Local memory (ctxpipe)\n\nOur own note.\n")

    init(repo.cwd, repo.home, "repo")

    const text = readFileSync(agentsMd, "utf8")
    expect(text).toMatch(
      /^## Local memory \(ctxpipe\)\n\nBefore a non-trivial task[^]*It holds the memory instructions\.\nWhen the person states a lasting rule[^]*Do not write a personal rule in this way\.\n\nOur own note\.\n$/,
    )
  })

  it("writes no HTML comment into an instruction file, at repo or user scope", () => {
    const fresh = freshRoots("no-comments")
    init(fresh.cwd, fresh.home, "both")
    const files = tree(fresh.root)
    const instructions = [
      // In the repository, AGENTS.md holds the one pointer (CTX-2224).
      "repo/AGENTS.md",
      "home/.codex/AGENTS.md",
      "home/.config/opencode/AGENTS.md",
      "home/.config/opencode/memory-capture.md",
      "home/.copilot/copilot-instructions.md",
      "home/.copilot/instructions/ctxpipe-memory.instructions.md",
    ]
    for (const path of instructions) {
      expect(files[path], path).toContain("## Local memory (ctxpipe)")
      expect(files[path], path).not.toContain("<!--")
    }
    expect(files["home/.codex/AGENTS.md"]).toContain(
      "Read `~/.agents/rules/ai-memory.md`",
    )
    expect(files["home/.agents/rules/ai-memory.md"]).toContain(
      "## Write / promote",
    )
  })

  it("keeps an edited seed file, the person's own skill and a private log", () => {
    const old = setUp("kept", layoutOf("0.3.0-repo"))
    const readme = join(old.cwd, ".ai", "memory", "README.md")
    const edited = `${readFileSync(readme, "utf8")}\nOur own note.\n`
    writeFileSync(readme, edited)
    const ownSkill = join(old.cwd, ".cursor", "skills", "our-skill", "SKILL.md")
    mkdirSync(dirname(ownSkill), { recursive: true })
    writeFileSync(ownSkill, "# Our skill\n")
    writeFileSync(join(old.cwd, ".ai", "memory", "progress.md"), "private\n")

    init(old.cwd, old.home, "repo")

    expect(readFileSync(readme, "utf8")).toBe(edited)
    expect(lstatSync(join(old.cwd, ".cursor", "skills")).isDirectory()).toBe(
      true,
    )
    expect(readFileSync(ownSkill, "utf8")).toBe("# Our skill\n")
    expect(readFileSync(join(old.cwd, ".gitignore"), "utf8")).toBe(
      `# ctxpipe local memory candidate inbox\n.ai/memory/events/**\n!.ai/memory/events/.gitkeep\n${OLD_LOG_LINES}`,
    )
  })

  it("keeps another MCP server in a file that had the 0.2.0 memory MCP", () => {
    const old = setUp("kept-mcp", layoutOf("0.2.0-repo"))
    const path = join(old.cwd, ".mcp.json")
    const config = JSON.parse(readFileSync(path, "utf8")) as {
      mcpServers: Record<string, unknown>
    }
    config.mcpServers.other = { command: "other-server" }
    writeFileSync(path, JSON.stringify(config))

    init(old.cwd, old.home, "repo")

    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      mcpServers: { other: { command: "other-server" } },
    })
  })
})

describe("memory doctor finds no older setup in a current one", () => {
  it("a current user-scope install, from a repository with no memory yet", () => {
    const setUpRepo = freshRoots("user-current")
    init(setUpRepo.cwd, setUpRepo.home, "user")
    const other = join(setUpRepo.root, "other")
    mkdirSync(other)
    git(other, "init", "-q")
    writeFileSync(join(other, ".gitignore"), "node_modules/\n")

    // The memory-root check reports the missing memory; no setup warning.
    const setup = doctorChecks(other, setUpRepo.home).find(
      (check) => check.name === "setup",
    )
    expect(setup).toBeUndefined()
  })

  it("a fresh repo-scope install when the repository is the home directory", () => {
    const { home } = freshRoots("home-repo-scope")
    git(home, "init", "-q")
    init(home, home, "repo")
    commitAll(home, "memory")

    expect(
      doctorChecks(home, home).find((check) => check.name === "setup"),
    ).toEqual({
      name: "setup",
      status: "ok",
      detail:
        "skipped: this repository is your home folder, so repo and home files are the same files",
    })
  })

  it("a current user-scope install when the repository is the home directory", () => {
    const { home } = freshRoots("home-repo")
    git(home, "init", "-q")
    init(home, home, "user")
    commitAll(home, "memory")

    const setup = doctorChecks(home, home).find(
      (check) => check.name === "setup",
    )
    expect(setup?.status).toBe("ok")
  })

  it("a current install beside a person's own GEMINI.md files", () => {
    const { cwd, home } = freshRoots("own-gemini-md")
    init(cwd, home, "repo")
    commitAll(cwd, "memory")
    // GEMINI.md is a file that people write: it does not mark the kit.
    writeFileSync(join(cwd, "GEMINI.md"), "# Our build\n\nRun the tests.\n")
    mkdirSync(join(home, ".gemini"))
    writeFileSync(
      join(home, ".gemini", "GEMINI.md"),
      "- I like short replies.\n",
    )

    const setup = doctorChecks(cwd, home).find(
      (check) => check.name === "setup",
    )
    expect(setup?.status).toBe("ok")
  })
})

describe("the upgrade keeps the current config", () => {
  it("keeps the values of init in a config that held only the 0.2.0 memory key", () => {
    const old = freshRoots("config")
    mkdirSync(join(old.cwd, ".ctxpipe"))
    writeFileSync(
      join(old.cwd, ".ctxpipe", "config.json"),
      JSON.stringify({ memory: { mode: "agentmemory" } }),
    )
    const script = join(old.cwd, "capture.sh")
    writeFileSync(script, "#!/usr/bin/env bash\n")
    commitAll(old.cwd, "0.2.0 config")

    ctxpipe(old.cwd, old.home, [
      "memory",
      "init",
      "--agents",
      "claude",
      "--capture-script",
      "capture.sh",
      "--non-interactive",
    ])

    expect(
      JSON.parse(
        readFileSync(join(old.cwd, ".ctxpipe", "config.json"), "utf8"),
      ),
    ).toEqual({ memoryCaptureScript: "capture.sh" })
  })
})

describe("the removal of a file that held only the 0.2.0 memory MCP", () => {
  it("leaves the file when an earlier step of the run added a server", () => {
    const old = setUp("added-server", layoutOf("0.2.0-repo"))
    const path = join(old.cwd, ".cursor", "mcp.json")
    const context = createOperationContext({ cwd: old.cwd, homeDir: old.home })
    const ops = buildMemoryUpgradeOperations({ context }).filter(
      operationChanges,
    )
    // Another step of the same run (for example `ctxpipe init --mcp`)
    // writes its server before the upgrade steps run.
    const config = JSON.parse(readFileSync(path, "utf8")) as {
      mcpServers: Record<string, unknown>
    }
    config.mcpServers.ctxpipe = { url: "https://app.ctxpipe.ai/mcp" }
    writeFileSync(path, JSON.stringify(config))

    for (const op of ops) applyOperation(op)

    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      mcpServers: { ctxpipe: { url: "https://app.ctxpipe.ai/mcp" } },
    })
  })
})

describe("memory doctor with a home folder that does not exist", () => {
  it("does not crash", () => {
    const old = setUp("no-home", layoutOf("0.5.1-repo"))

    const checks = doctorChecks(old.cwd, join(old.root, "missing-home"))

    expect(checks.find((check) => check.name === "setup")?.status).toBe("warn")
  })
})

describe("the upgrade of a layout with links", () => {
  it("leaves the shared skills when the host folder is a link to .agents", () => {
    const old = setUp("linked", layoutOf("0.5.1-repo"))
    rmSync(join(old.cwd, ".cursor"), { recursive: true })
    mkdirSync(join(old.cwd, ".agents"), { recursive: true })
    symlinkSync(".agents", join(old.cwd, ".cursor"))

    // The second run finds .cursor/skills, which is the shared folder.
    init(old.cwd, old.home, "repo")
    init(old.cwd, old.home, "repo")

    const skill = join(
      old.cwd,
      ".agents",
      "skills",
      "capture-lesson",
      "SKILL.md",
    )
    expect(readFileSync(skill, "utf8")).toContain("capture-lesson")
    expect(lstatSync(join(old.cwd, ".agents", "skills")).isDirectory()).toBe(
      true,
    )
  })
})

describe("memory doctor names only the scope that is older", () => {
  it("an older repository setup beside a current user-scope install", () => {
    const old = setUp("mixed", layoutOf("0.5.1-repo"))
    init(old.cwd, old.home, "user")

    const setup = doctorChecks(old.cwd, old.home).find(
      (check) => check.name === "setup",
    )
    expect(setup?.detail).toBe(
      `older than this CLI — run \`npx -y ctxpipe memory init --agents ${AGENTS} --scope repo\``,
    )
  })
})

describe("doctor finds each host that init sets up", () => {
  // The host files of doctor (harness.ts) are a second list beside the
  // operations of init; this keeps the two lists the same.
  it.each(["repo", "user"] as const)("%s scope", (scope) => {
    const { cwd, home } = freshRoots(`hosts-${scope}`)
    init(cwd, home, scope)

    expect(installedHosts(cwd, home)[scope].join(",")).toBe(AGENTS)
  })
})
