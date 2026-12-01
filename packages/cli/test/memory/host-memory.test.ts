import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { parse } from "smol-toml"
import { describe, expect, it } from "vitest"

import { ctxpipe, doctorCheck, freshRepo, init, plannedChanges } from "./cli.js"

// Claude Code auto memory and Codex memories keep their own memory beside
// .ai/memory. `memory init` turns them off for the repository, unless the user
// keeps them (CTX-1851).

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
}

function hostMemoryCheck(
  cwd: string,
  home: string,
  extraEnv: Record<string, string> = {},
) {
  return doctorCheck(cwd, home, "host-memory", extraEnv)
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

  it("adds the key to a [features] table that has no memories key, and keeps its other keys", () => {
    const { cwd, home } = freshRepo("features")
    mkdirSync(join(cwd, ".codex"), { recursive: true })
    const configPath = join(cwd, ".codex", "config.toml")
    writeFileSync(
      configPath,
      'model = "gpt"\n\n[features]\nmulti_agent = true\n\n[mcp_servers.x]\nurl = "https://example.com/mcp"\n',
    )

    init(cwd, home, "codex")

    const config = parse(readFileSync(configPath, "utf8")) as {
      features?: Record<string, unknown>
      mcp_servers?: Record<string, unknown>
    }
    expect(config.features).toEqual({ multi_agent: true, memories: false })
    expect(config.mcp_servers).toEqual({
      x: { url: "https://example.com/mcp" },
    })
  })

  // Lead decision (CTX-1851): init edits only the two simple forms. Each
  // other form stays as it is, and init and doctor name the manual step.
  it("appends a [features] table when only a profile has features, and keeps the profile", () => {
    const { cwd, home } = freshRepo("toml-profile")
    mkdirSync(join(cwd, ".codex"), { recursive: true })
    const configPath = join(cwd, ".codex", "config.toml")
    writeFileSync(configPath, "[profiles.fast]\nfeatures.memories = true\n")

    init(cwd, home, "codex")

    const config = parse(readFileSync(configPath, "utf8")) as {
      features?: Record<string, unknown>
      profiles?: { fast?: { features?: Record<string, unknown> } }
    }
    expect(config.features).toEqual({ memories: false })
    expect(config.profiles?.fast?.features).toEqual({ memories: true })
  })

  // Lead decision (CTX-1851): init reads the config with a TOML parser, and
  // writes only in the two simple forms. For each other form it changes
  // nothing and names the step; doctor reads the parsed value.
  it.each([
    [
      "a memories value in the [features] table",
      "[features]\nmemories = true\n",
      "on",
    ],
    ["an inline features table", "features = { multi_agent = true }\n", "off"],
    [
      "an inline table with a comment",
      "features = { multi_agent = true } # memories = true\n",
      "off",
    ],
    [
      "an inline table that turns them on",
      "features = { memories = true }\n",
      "on",
    ],
    ["a dotted features key", "features.multi_agent = true\n", "off"],
    [
      "a file that is not valid TOML",
      'model = "gpt\n[mcp_servers.x\n',
      "unread",
    ],
  ])(
    "changes nothing for %s, and names the manual step",
    (_form, before, doctor) => {
      const { cwd, home } = freshRepo("toml-manual")
      // Codex reads the project config only in a project that the user trusts.
      mkdirSync(join(home, ".codex"), { recursive: true })
      writeFileSync(
        join(home, ".codex", "config.toml"),
        `[projects.${JSON.stringify(realpathSync(cwd))}]\ntrust_level = "trusted"\n`,
      )
      mkdirSync(join(cwd, ".codex"), { recursive: true })
      const configPath = join(cwd, ".codex", "config.toml")
      writeFileSync(configPath, before)

      const planned = plannedChanges(cwd, home, "codex")
      init(cwd, home, "codex")

      const step =
        "set `memories = false` under `[features]` in .codex/config.toml"
      expect(planned).toContainEqual(expect.stringContaining(step))
      expect(
        planned.filter((line) => line.startsWith("turn off Codex memories at")),
      ).toEqual([])
      const after = readFileSync(configPath, "utf8")
      expect(after.startsWith(before.trimEnd())).toBe(true)
      expect(after).not.toContain("memories = false")
      const check = hostMemoryCheck(cwd, home)
      if (doctor === "off") {
        // Not set: Codex memories are off by default.
        expect(check?.status).toBe("ok")
      } else {
        expect(check?.status).toBe("warn")
        expect(check?.detail).toContain(step)
        expect(check?.detail).toMatch(
          doctor === "unread" ? /could not read/ : /Codex memories are on/,
        )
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
