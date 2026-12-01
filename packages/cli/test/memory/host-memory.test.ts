import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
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

function hostMemoryCheck(cwd: string, home: string) {
  return doctorCheck(cwd, home, "host-memory")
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
  // nothing and names the step; doctor reports the committed value.
  it.each([
    [
      "a memories value in the [features] table",
      "[features]\nmemories = true\n",
      "on",
    ],
    [
      "an inline features table",
      "features = { multi_agent = true }\n",
      "not set",
    ],
    [
      "an inline table with a comment",
      "features = { multi_agent = true } # memories = true\n",
      "not set",
    ],
    [
      "an inline table that turns them on",
      "features = { memories = true }\n",
      "on",
    ],
    ["a dotted features key", "features.multi_agent = true\n", "not set"],
    [
      "a file that is not valid TOML",
      'model = "gpt\n[mcp_servers.x\n',
      "unread",
    ],
  ])(
    "changes nothing for %s, and names the manual step",
    (_form, before, doctor) => {
      const { cwd, home } = freshRepo("toml-manual")
      mkdirSync(join(cwd, ".codex"), { recursive: true })
      const configPath = join(cwd, ".codex", "config.toml")
      writeFileSync(configPath, before)

      const planned = plannedChanges(cwd, home, "codex")
      const output = init(cwd, home, "codex")

      const step =
        "set `memories = false` under `[features]` in .codex/config.toml"
      expect(planned).toContainEqual(expect.stringContaining(step))
      expect(
        planned.filter((line) => line.startsWith("turn off Codex memories at")),
      ).toEqual([])
      const after = readFileSync(configPath, "utf8")
      expect(after.startsWith(before.trimEnd())).toBe(true)
      expect(after).not.toContain("memories = false")
      // The summary does not claim a change that init did not make.
      expect(output).toContain(
        "Codex memories not changed in this repo: turn them off by hand",
      )
      expect(output).not.toContain("Codex memories off in this repo")
      const check = hostMemoryCheck(cwd, home)
      expect(check?.status).toBe("warn")
      expect(check?.detail).toContain(step)
      expect(check?.detail).toContain(
        doctor === "unread"
          ? "could not read .codex/config.toml"
          : `Codex memories are ${doctor} in .codex/config.toml`,
      )
      // init cannot change this form, so doctor names only the manual step.
      expect(check?.detail).not.toContain("memory init")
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

  it("changes no home file at repo scope", () => {
    const { cwd, home } = freshRepo("repo-scope")

    init(cwd, home, "claude,codex", "--scope", "repo")

    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false)
    expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false)
  })

  // The repository setting reaches a checkout only once it has the commit; the
  // user setting reaches each new session at once (CTX-1869).
  it("turns the memory off in the user settings at both scope", () => {
    const { cwd, home } = freshRepo("user-scope")
    mkdirSync(join(home, ".claude"), { recursive: true })
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ theme: "dark" }),
    )

    const planned = plannedChanges(cwd, home, "claude,codex", "--scope", "both")
    init(cwd, home, "claude,codex", "--scope", "both")

    expect(
      planned.filter(
        (line) => line.includes("turn off") && line.includes(home),
      ),
    ).toHaveLength(2)
    expect(readJson(join(home, ".claude", "settings.json"))).toMatchObject({
      theme: "dark",
      autoMemoryEnabled: false,
    })
    expect(
      parse(readFileSync(join(home, ".codex", "config.toml"), "utf8")).features,
    ).toEqual({ memories: false })
  })

  it("keeps a value that the user set, and keeps all with --keep-host-memory", () => {
    const set = freshRepo("user-chosen")
    mkdirSync(join(set.home, ".claude"), { recursive: true })
    writeFileSync(
      join(set.home, ".claude", "settings.json"),
      JSON.stringify({ autoMemoryEnabled: true }),
    )
    mkdirSync(join(set.home, ".codex"), { recursive: true })
    writeFileSync(
      join(set.home, ".codex", "config.toml"),
      "[features]\nmemories = true\n",
    )
    init(set.cwd, set.home, "claude,codex", "--scope", "user")
    expect(
      readJson(join(set.home, ".claude", "settings.json")).autoMemoryEnabled,
    ).toBe(true)
    expect(
      readFileSync(join(set.home, ".codex", "config.toml"), "utf8"),
    ).toContain("memories = true")

    const kept = freshRepo("user-keep")
    init(kept.cwd, kept.home, "claude", "--scope", "user", "--keep-host-memory")
    expect(
      readJson(join(kept.home, ".claude", "settings.json")).autoMemoryEnabled,
    ).toBeUndefined()
  })

  it("names the manual step for a user settings file that it cannot read", () => {
    const { cwd, home } = freshRepo("user-unread")
    mkdirSync(join(home, ".claude"), { recursive: true })
    writeFileSync(join(home, ".claude", "settings.json"), "{ not json")
    mkdirSync(join(home, ".codex"), { recursive: true })
    writeFileSync(join(home, ".codex", "config.toml"), "[features\n")

    const output = init(cwd, home, "claude,codex", "--scope", "user")

    expect(output).toContain(
      "Claude Code auto memory not changed in your user settings",
    )
    expect(output).toContain(
      "Codex memories not changed in your user settings: turn them off by hand",
    )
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

describe("memory doctor reports the committed host memory setting", () => {
  const override =
    "An environment variable or another settings file on a machine can still change this."

  it("warns when the committed config does not set Claude Code auto memory", () => {
    const { cwd, home } = freshRepo("doctor-claude")
    init(cwd, home, "claude", "--keep-host-memory")

    const check = hostMemoryCheck(cwd, home)

    expect(check?.status).toBe("warn")
    expect(check?.detail).toMatch(
      /^Claude Code auto memory is not set in \.claude\/settings\.json: run `.+ memory init` \(with --scope both for your user settings too\), or set "autoMemoryEnabled": false in \.claude\/settings\.json\. /,
    )
    expect(check?.detail).toContain(override)
  })

  it("warns when the committed config turns Claude Code auto memory on", () => {
    const { cwd, home } = freshRepo("doctor-claude-on")
    mkdirSync(join(cwd, ".claude"), { recursive: true })
    writeFileSync(
      join(cwd, ".claude", "settings.json"),
      '{ "autoMemoryEnabled": true }',
    )

    const check = hostMemoryCheck(cwd, home)

    expect(check?.status).toBe("warn")
    expect(check?.detail).toContain(
      "Claude Code auto memory is on in .claude/settings.json",
    )
  })

  it("warns when it cannot read the committed Claude Code settings", () => {
    const { cwd, home } = freshRepo("doctor-claude-unread")
    mkdirSync(join(cwd, ".claude"), { recursive: true })
    writeFileSync(join(cwd, ".claude", "settings.json"), "{ not json")

    const check = hostMemoryCheck(cwd, home)

    expect(check?.status).toBe("warn")
    expect(check?.detail).toContain("could not read .claude/settings.json")
  })

  it("warns that it cannot read a settings path that exists but is not a readable file", () => {
    const { cwd, home } = freshRepo("doctor-claude-dir")
    mkdirSync(join(cwd, ".claude", "settings.json"), { recursive: true })

    const check = hostMemoryCheck(cwd, home)

    expect(check?.status).toBe("warn")
    expect(check?.detail).toContain("could not read .claude/settings.json")
  })

  it("warns when the committed config does not set Codex memories, and is ok after init", () => {
    const { cwd, home } = freshRepo("doctor-codex")
    init(cwd, home, "codex", "--keep-host-memory")

    const check = hostMemoryCheck(cwd, home)

    expect(check?.status).toBe("warn")
    expect(check?.detail).toContain(
      "Codex memories are not set in .codex/config.toml",
    )

    init(cwd, home, "codex")
    expect(hostMemoryCheck(cwd, home)?.status).toBe("ok")
  })

  it("is ok after init turned both off, and names the machine overrides", () => {
    const { cwd, home } = freshRepo("doctor-ok")
    init(cwd, home, "claude,codex")

    const check = hostMemoryCheck(cwd, home)

    expect(check?.status).toBe("ok")
    expect(check?.detail).toBe(
      `Claude Code auto memory, Codex memories off in the committed config. ${override}`,
    )
  })
})

describe("memory doctor and the user setting of the hosts' memory", () => {
  it("is ok when only the user settings turn the memory off", () => {
    const { cwd, home } = freshRepo("doctor-user-off")
    init(cwd, home, "claude", "--keep-host-memory")
    mkdirSync(join(home, ".claude"), { recursive: true })
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ autoMemoryEnabled: false }),
    )

    expect(hostMemoryCheck(cwd, home)?.status).toBe("ok")
  })

  it("warns when the repository turns it on, also when the user settings turn it off", () => {
    // Project settings take precedence over user settings.
    const { cwd, home } = freshRepo("doctor-repo-on")
    init(cwd, home, "claude", "--keep-host-memory")
    writeFileSync(
      join(cwd, ".claude", "settings.json"),
      JSON.stringify({
        ...readJson(join(cwd, ".claude", "settings.json")),
        autoMemoryEnabled: true,
      }),
    )
    mkdirSync(join(home, ".claude"), { recursive: true })
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ autoMemoryEnabled: false }),
    )

    const check = hostMemoryCheck(cwd, home)
    expect(check?.status).toBe("warn")
    expect(check?.detail).not.toContain("\n")
  })
})
