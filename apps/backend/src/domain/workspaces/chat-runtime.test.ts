import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  hostedSizeCapCommand,
  WORKSPACE_CHAT_OPENCODE_PORT,
  WORKSPACE_CHAT_RUNTIME,
  WORKSPACE_CHAT_SANDBOX_SETUP,
  WORKSPACE_CHAT_THREAD_SETUP,
  workspaceChatRuntimeConfig,
} from "./chat-runtime.js"
import { CONVERSATION_SANDBOX_GIT_EXCLUDE_LINES } from "./conversation-files.js"
import { WORKSPACE_CHAT_OPENCODE_CLI } from "./workspace-chat-opencode-cli.js"
import { WORKSPACE_CHAT_OPENCODE_CONFIG_FOLDER_FILES } from "./workspace-chat-opencode-contract.js"

describe("workspace chat runtime", () => {
  it("locks TanStack chat + withSandbox + opencodeText", () => {
    expect(WORKSPACE_CHAT_RUNTIME).toMatchObject({
      transport: "tanstack_chat",
      sandbox: "withSandbox",
      harness: "opencodeText",
      permissionMode: "acceptEdits",
    })
  })

  it("installs opencode in the sandbox and publishes the serve port", () => {
    expect(WORKSPACE_CHAT_OPENCODE_PORT).toBe(4096)
    expect(WORKSPACE_CHAT_SANDBOX_SETUP.join("\n")).toMatch(
      /command -v opencode/,
    )
    expect(WORKSPACE_CHAT_SANDBOX_SETUP.join("\n")).toContain(
      WORKSPACE_CHAT_OPENCODE_CLI,
    )
  })

  // The checks run the OpenCode and the ast-grep of the root devDependencies
  // (pnpm install), so they must be the versions of the sandbox images.
  it("pins the host tools of the checks at the versions of the sandbox", () => {
    const repoRoot = join(
      dirname(fileURLToPath(import.meta.url)),
      "../../../../..",
    )
    const root = JSON.parse(
      readFileSync(join(repoRoot, "package.json"), "utf8"),
    ) as { devDependencies: Record<string, string> }
    const pinned = (name: string) => `${name}@${root.devDependencies[name]}`
    const sandboxImage = readFileSync(
      join(repoRoot, "scripts/chat-sandbox/Dockerfile"),
      "utf8",
    )
    expect(pinned("opencode-ai")).toBe(WORKSPACE_CHAT_OPENCODE_CLI)
    expect(sandboxImage).toContain(` ${pinned("opencode-ai")} `)
    expect(sandboxImage).toContain(` ${pinned("@ast-grep/cli")} `)
  })

  it("writes the OpenCode config where OpenCode reads it, the config folder files under XDG_CONFIG_HOME, and excludes harness paths from git", () => {
    const cloneSetup = [
      WORKSPACE_CHAT_SANDBOX_SETUP[1],
      WORKSPACE_CHAT_THREAD_SETUP[1],
    ].join("\n")
    const repo = mkdtempSync(join(tmpdir(), "ws-chat-exclude-"))
    const home = mkdtempSync(join(tmpdir(), "ws-chat-opencode-home-"))
    // Not in HOME: a Nitro session gives each command the home of its user.
    const opencodeConfig = join(
      mkdtempSync(join(tmpdir(), "ws-chat-opencode-config-")),
      "conversation",
      "opencode.json",
    )
    execFileSync("git", ["init", "-b", "main"], { cwd: repo })
    writeFileSync(join(repo, "README.md"), "already cloned\n")
    execFileSync("git", ["add", "README.md"], { cwd: repo })
    execFileSync(
      "git",
      [
        "-c",
        "user.email=setup@ctxpipe.test",
        "-c",
        "user.name=setup",
        "commit",
        "-m",
        "init",
      ],
      { cwd: repo },
    )
    const out = execFileSync(
      "sh",
      ["-c", `{ ${cloneSetup} ; } 2>&1; printf "\\n__BSSH_0__ $?\\n"`],
      {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, "config"),
          OPENCODE_CONFIG: opencodeConfig,
          CTXPIPE_OPENCODE_JSON: '{"enabled_providers":["ctxpipe"]}',
        },
      },
    )
    expect(out).toMatch(/__BSSH_0__ 0/)
    expect(existsSync(join(repo, "opencode.json"))).toBe(false)
    expect(readFileSync(opencodeConfig, "utf8")).toContain("enabled_providers")
    // OpenCode does not npm-install its plugin package (CTX-1903).
    const configFolder = join(home, "config", "opencode")
    expect(readdirSync(join(configFolder, "node_modules"))).toEqual([])
    for (const [name, text] of Object.entries(
      WORKSPACE_CHAT_OPENCODE_CONFIG_FOLDER_FILES,
    ))
      expect(readFileSync(join(configFolder, name), "utf8")).toBe(`${text}\n`)
    const exclude = readFileSync(join(repo, ".git/info/exclude"), "utf8")
    for (const line of CONVERSATION_SANDBOX_GIT_EXCLUDE_LINES) {
      expect(exclude).toContain(line)
    }
  })

  it("lets the agent commit in a sandbox that has no Git identity", () => {
    const repo = mkdtempSync(join(tmpdir(), "ws-chat-identity-"))
    const home = mkdtempSync(join(tmpdir(), "ws-chat-identity-home-"))
    // A sandbox has no Git identity, and Git cannot guess one there from
    // the host name. useConfigOnly gives this host the same result.
    const globalConfig = join(home, ".gitconfig")
    writeFileSync(globalConfig, "[user]\n\tuseConfigOnly = true\n")
    // Remove the host's Git identity variables: they win over the config
    // that the checkout step writes.
    const hostEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(key),
      ),
    )
    const env = {
      ...hostEnv,
      HOME: home,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
    }
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env })
    execFileSync(
      "git",
      ["-c", "user.name=seed", "-c", "user.email=seed@example.test"].concat([
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "seed",
      ]),
      { cwd: repo, env },
    )
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      env,
      encoding: "utf8",
    }).trim()
    // The checkout step, as for a fresh clone with no published branch.
    execFileSync("sh", ["-c", WORKSPACE_CHAT_THREAD_SETUP[0]], {
      cwd: repo,
      env: { ...env, CTXPIPE_CLONE_SHA: sha, CTXPIPE_CLONE_BRANCH: "main" },
    })
    writeFileSync(join(repo, "note.md"), "agent edit\n")
    execFileSync("git", ["add", "note.md"], { cwd: repo, env })
    execFileSync("git", ["commit", "-q", "-m", "docs: add note"], {
      cwd: repo,
      env,
    })
    expect(
      execFileSync("git", ["log", "-1", "--format=%an <%ae>"], {
        cwd: repo,
        env,
        encoding: "utf8",
      }).trim(),
    ).toBe("ctxpipe <workspace-chat@ctxpipe.local>")
  })

  it("puts opencode and GNU find on the backend image PATH", () => {
    const dockerfile = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../../Dockerfile"),
      "utf8",
    )
    expect(dockerfile).toContain(WORKSPACE_CHAT_OPENCODE_CLI)
    expect(dockerfile).toMatch(/findutils/)
  })

  it("exposes onPermissionRequest", async () => {
    const runtime = workspaceChatRuntimeConfig({
      writeStatus: "writable",
    })
    await expect(
      runtime.onPermissionRequest({
        id: "perm_1",
        sessionID: "sess_1",
        type: "git_push",
        title: "git_push",
      }),
    ).resolves.toBe("reject")
    await expect(
      runtime.onPermissionRequest({
        id: "perm_2",
        sessionID: "sess_1",
        type: "apply_patch",
        title: "apply_patch",
      }),
    ).resolves.toBe("once")
  })
})

describe("hosted repository-size cap", () => {
  const check = (dir: string, command: string) => {
    try {
      execFileSync("sh", ["-c", command], { cwd: dir, encoding: "utf8" })
      return { exitCode: 0, stdout: "" }
    } catch (error) {
      const failed = error as { status: number; stdout: string }
      return { exitCode: failed.status, stdout: failed.stdout }
    }
  }

  it("fails a checkout above the cap with a clear message, and passes one below it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hosted-cap-"))
    writeFileSync(join(dir, "data.bin"), Buffer.alloc(3 * 1024 * 1024, 1))
    const over = check(dir, hostedSizeCapCommand(0.001, 0))
    expect(over.exitCode).toBe(1)
    expect(over.stdout).toMatch(
      /^This repository is too large for a hosted sandbox: its checkout uses \d+ MB, and the limit is 0\.001 GB\.$/m,
    )
    expect(check(dir, hostedSizeCapCommand(1, 0)).exitCode).toBe(0)
  })

  it("fails when the checkout leaves too little free disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "hosted-cap-"))
    // More free space than any test disk has.
    expect(check(dir, hostedSizeCapCommand(6, 1024 ** 3)).exitCode).toBe(1)
  })

  it("has a 6 GB cap by default", () => {
    expect(hostedSizeCapCommand()).toContain("-gt 6291456")
  })
})
