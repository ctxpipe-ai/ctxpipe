import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { parse } from "smol-toml"
import { describe, expect, it } from "vitest"

// Claude Code auto memory and Codex memories keep their own memory beside
// .ai/memory. `memory init` turns them off for the repository, unless the user
// keeps them (CTX-1851).

const BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "bin",
  "ctxpipe.js",
)

function freshRepo(name: string): { cwd: string; home: string } {
  const cwd = mkdtempSync(join(tmpdir(), `ctxpipe-host-memory-${name}-`))
  execFileSync("git", ["init", "-q"], { cwd })
  const home = mkdtempSync(join(tmpdir(), `ctxpipe-host-memory-${name}-home-`))
  return { cwd, home }
}

function ctxpipe(
  cwd: string,
  home: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    CTXPIPE_ORG_SLUG: "",
    CTXPIPE_ORG: "",
    ...extraEnv,
  }
  // The host settings of the person who runs the tests stay out.
  for (const key of [
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
  ]) {
    if (!(key in extraEnv)) delete env[key]
  }
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env,
  })
}

function init(cwd: string, home: string, agents: string, ...more: string[]) {
  return ctxpipe(cwd, home, [
    "memory",
    "init",
    "--agents",
    agents,
    "--non-interactive",
    ...more,
  ])
}

function plannedChanges(
  cwd: string,
  home: string,
  agents: string,
  ...more: string[]
): string[] {
  const out = JSON.parse(
    init(cwd, home, agents, "--dry-run", "--json", ...more),
  ) as { operations: string[] }
  return out.operations
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
}

function hostMemoryCheck(
  cwd: string,
  home: string,
  extraEnv: Record<string, string> = {},
) {
  const out = JSON.parse(
    ctxpipe(cwd, home, ["memory", "doctor", "--json"], extraEnv),
  ) as { checks: Array<{ name: string; status: string; detail: string }> }
  return out.checks.find((check) => check.name === "host-memory")
}

/** A user Codex config that turns memories on, with a trust level for the repository. */
function writeUserCodexConfig(home: string, cwd: string, trust: string) {
  mkdirSync(join(home, ".codex"), { recursive: true })
  writeFileSync(
    join(home, ".codex", "config.toml"),
    `[features]\nmemories = true\n\n[projects.${JSON.stringify(realpathSync(cwd))}]\ntrust_level = "${trust}"\n`,
  )
}

describe("memory init turns off the hosts' own memory in the repository", () => {
  it("names each change in the plan", () => {
    const { cwd, home } = freshRepo("plan")

    const planned = plannedChanges(cwd, home, "claude,codex")

    expect(planned).toContainEqual(
      expect.stringMatching(
        /turn off Claude Code auto memory .*\.claude\/settings\.json/,
      ),
    )
    expect(planned).toContainEqual(
      expect.stringMatching(/turn off Codex memories .*\.codex\/config\.toml/),
    )
  })

  it("writes the off settings next to the capture hooks", () => {
    const { cwd, home } = freshRepo("apply")

    init(cwd, home, "claude,codex")

    const settings = readJson(join(cwd, ".claude", "settings.json"))
    expect(settings.autoMemoryEnabled).toBe(false)
    expect(settings.hooks).toBeDefined()
    const toml = readFileSync(join(cwd, ".codex", "config.toml"), "utf8")
    expect(toml).toMatch(/^\[features\]\nmemories = false$/m)
    expect(toml).toContain("memory capture")
  })

  it("sets the key in an existing [features] table, and keeps its other keys", () => {
    const { cwd, home } = freshRepo("features")
    mkdirSync(join(cwd, ".codex"), { recursive: true })
    const configPath = join(cwd, ".codex", "config.toml")
    writeFileSync(
      configPath,
      'model = "gpt"\n\n[features]\nmulti_agent = true\nmemories = true\n\n[mcp_servers.x]\nurl = "https://example.com/mcp"\n',
    )

    init(cwd, home, "codex")

    const toml = readFileSync(configPath, "utf8")
    expect(toml.match(/^\[features\]$/gm)).toHaveLength(1)
    expect(toml).toMatch(
      /^\[features\]\nmulti_agent = true\nmemories = false\n/m,
    )
    expect(toml).toContain('[mcp_servers.x]\nurl = "https://example.com/mcp"')
  })

  it.each([
    {
      form: "an inline features table",
      before: "features = { multi_agent = true, memories = true }\n",
      other: { multi_agent: true },
    },
    {
      form: "an inline features table with no memories key",
      before: "features = { multi_agent = true }\n",
      other: { multi_agent: true },
    },
    {
      form: "an inline features table with a comment that names memories",
      before:
        'features = { multi_agent = true, note = "{memories}" } # memories = true\n',
      other: { multi_agent: true, note: "{memories}" },
    },
    {
      form: "a dotted features key at the root",
      before:
        'features.multi_agent = true\n\n[mcp_servers.x]\nurl = "https://example.com/mcp"\n',
      other: { multi_agent: true },
    },
    {
      form: "a features key in a profile only",
      before: "[profiles.fast]\nfeatures.memories = true\n",
      other: {},
    },
  ])(
    "turns memories off at the root for $form, and the TOML stays valid",
    ({ before, other }) => {
      const { cwd, home } = freshRepo("toml-form")
      mkdirSync(join(cwd, ".codex"), { recursive: true })
      const configPath = join(cwd, ".codex", "config.toml")
      writeFileSync(configPath, before)

      init(cwd, home, "codex")

      const config = parse(readFileSync(configPath, "utf8")) as {
        features?: Record<string, unknown>
        profiles?: Record<string, { features?: Record<string, unknown> }>
      }
      expect(config.features).toEqual({ ...other, memories: false })
      if (before.includes("[profiles.fast]")) {
        // A profile keeps its own choice.
        expect(config.profiles?.fast?.features).toEqual({ memories: true })
      }
    },
  )

  it("keeps the hosts' memory with --keep-host-memory", () => {
    const { cwd, home } = freshRepo("keep")

    const planned = plannedChanges(
      cwd,
      home,
      "claude,codex",
      "--keep-host-memory",
    )
    init(cwd, home, "claude,codex", "--keep-host-memory")

    expect(planned.filter((line) => line.includes("turn off"))).toEqual([])
    expect(
      readJson(join(cwd, ".claude", "settings.json")).autoMemoryEnabled,
    ).toBeUndefined()
    expect(
      readFileSync(join(cwd, ".codex", "config.toml"), "utf8"),
    ).not.toContain("[features]")
  })

  it("changes no home file: the setting is for this repository only", () => {
    const { cwd, home } = freshRepo("user-scope")

    init(cwd, home, "claude,codex", "--scope", "both")

    expect(
      readJson(join(home, ".claude", "settings.json")).autoMemoryEnabled,
    ).toBeUndefined()
    expect(
      readFileSync(join(home, ".codex", "config.toml"), "utf8"),
    ).not.toContain("[features]")
  })

  it("lists nothing to change on a second run", () => {
    const { cwd, home } = freshRepo("rerun")
    init(cwd, home, "claude,codex")

    expect(plannedChanges(cwd, home, "claude,codex")).toEqual([])
  })
})

describe("init --memory turns off the hosts' own memory too", () => {
  it("writes the off setting, and keeps it with --keep-host-memory", () => {
    const run = (name: string, ...more: string[]) => {
      const { cwd, home } = freshRepo(name)
      ctxpipe(cwd, home, [
        "init",
        "--org",
        "acme",
        "--scope",
        "repo",
        "--agents",
        "claude",
        "--memory",
        "--no-mcp",
        "--non-interactive",
        ...more,
      ])
      return readJson(join(cwd, ".claude", "settings.json")).autoMemoryEnabled
    }

    expect(run("init-off")).toBe(false)
    expect(run("init-keep", "--keep-host-memory")).toBeUndefined()
  })
})

describe("memory doctor reports a host memory that is still on", () => {
  it("warns when Claude Code auto memory is on for the repository", () => {
    const { cwd, home } = freshRepo("doctor-claude")
    init(cwd, home, "claude", "--keep-host-memory")

    const check = hostMemoryCheck(cwd, home)

    expect(check?.status).toBe("warn")
    expect(check?.detail).toMatch(/Claude Code auto memory is on/)
    expect(check?.detail).toMatch(/autoMemoryEnabled/)
  })

  it("warns for a host that the repository uses with no capture hook", () => {
    const { cwd, home } = freshRepo("doctor-no-hook")
    mkdirSync(join(cwd, ".claude"), { recursive: true })
    writeFileSync(join(cwd, ".claude", "settings.json"), "{}")

    const check = hostMemoryCheck(cwd, home)

    expect(check?.status).toBe("warn")
    expect(check?.detail).toMatch(
      /^Claude Code auto memory is on, so \.ai\/memory is not the one agent memory: /,
    )
  })

  it("is ok after init turned it off, and when the environment turns it off", () => {
    const { cwd, home } = freshRepo("doctor-ok")
    init(cwd, home, "claude,codex")
    expect(hostMemoryCheck(cwd, home)?.status).toBe("ok")

    const other = freshRepo("doctor-env")
    init(other.cwd, other.home, "claude", "--keep-host-memory")
    expect(
      hostMemoryCheck(other.cwd, other.home, {
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      })?.status,
    ).toBe("ok")
  })

  it("follows the Claude Code settings order: a local file wins over the project file", () => {
    const { cwd, home } = freshRepo("doctor-local")
    init(cwd, home, "claude")
    writeFileSync(
      join(cwd, ".claude", "settings.local.json"),
      '{ "autoMemoryEnabled": true }',
    )

    expect(hostMemoryCheck(cwd, home)?.status).toBe("warn")
  })

  it("warns when the user's Codex config turns memories on and the repository does not turn them off", () => {
    const { cwd, home } = freshRepo("doctor-codex")
    writeUserCodexConfig(home, cwd, "trusted")
    init(cwd, home, "codex", "--keep-host-memory")

    const check = hostMemoryCheck(cwd, home)

    expect(check?.status).toBe("warn")
    expect(check?.detail).toMatch(/Codex memories are on/)

    init(cwd, home, "codex")
    expect(hostMemoryCheck(cwd, home)?.status).toBe("ok")
  })

  it("warns while Codex does not trust the project: Codex then skips the project setting", () => {
    const { cwd, home } = freshRepo("doctor-untrusted")
    writeUserCodexConfig(home, cwd, "untrusted")
    init(cwd, home, "codex")

    const check = hostMemoryCheck(cwd, home)

    expect(check?.status).toBe("warn")
    expect(check?.detail).toMatch(/trust/)
  })
})
