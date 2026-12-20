import { Command, Option } from "commander"

import { addAwsCommands, HandledExit } from "./aws/command.js"
import {
  runAuthLogin,
  runAuthLogout,
  runAuthWhoami,
  runDoctor,
  runInit,
  runMcpAdd,
  runMcpDoctor,
} from "./commands.js"
import {
  CLIENTS,
  DEFAULT_BASE_URL,
  MCP_API_KEY_MINT_HINT,
  MCP_AUTH_MODES,
} from "./constants.js"
import { mcpLogin, mcpLogout, grantEntry } from "./mcp/login.js"
import { addReadCommands } from "./mcp/reads.js"
import {
  runLegacyMemoryRepair,
  runMemoryCaptureDismiss,
  runMemoryCaptureFinalize,
  runMemoryCaptureObserve,
  runMemoryCapturePromote,
  runMemoryCaptureJudge,
  runMemoryCaptureDigest,
  runMemoryDoctor,
  runMemoryInit,
  runMemoryStatus,
  runMemoryStop,
} from "./memory/index.js"
import { packageVersion } from "./version.js"

function collectList(value: string, previous: string[]): string[] {
  return [
    ...previous,
    ...value
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean),
  ]
}

function resolveNonInteractive(raw: Record<string, unknown>): boolean {
  return Boolean(raw.nonInteractive || raw.yes)
}

function addMcpAuthOptions(command: Command): Command {
  return command.addOption(
    new Option(
      "--auth <oauth|api-key>",
      "MCP auth: oauth writes URL-only config (default). api-key writes a CTXPIPE_API_KEY interpolation in the requested scope; mint organisation keys in Organisation settings, personal keys under User account; set CTXPIPE_API_KEY in the MCP client environment",
    ).choices([...MCP_AUTH_MODES]),
  )
}

function addNonInteractiveOption(command: Command): Command {
  return command
    .option(
      "--non-interactive, -y",
      "Apply without prompts; required for scripts/CI when stdin is not a TTY",
      false,
    )
    .addOption(
      new Option("--yes", "Deprecated alias for --non-interactive").hideHelp(),
    )
}

export async function runProgram(
  argv: string[],
  keychain = grantEntry,
): Promise<void> {
  const program = new Command()
    .name("ctxpipe")
    .description(
      "Search Workspaces, read sources and connect agents to ctxpipe.\nDeploy ctxpipe to your AWS account: npx ctxpipe@latest aws --help",
    )
    .version(packageVersion, "-V, --version", "output the version number")
    .addHelpText(
      "after",
      `
Human setup:
  npx ctxpipe init

Examples (non-interactive):
  npx ctxpipe init --org acme --agents codex,claude --scope repo --non-interactive
  npx ctxpipe mcp add --client cursor --scope repo --non-interactive
  npx ctxpipe mcp add --client cursor --scope both --auth api-key --non-interactive
  npx ctxpipe doctor --json
  npx ctxpipe doctor mcp --url "https://app.example.com/mcp"
`,
    )

  addMcpAuthOptions(
    addNonInteractiveOption(
      program
        .command("init")
        .description(
          "Initialize the current repo (or user scope) for ctxpipe. Writes .ctxpipe/config.json and optional MCP client configs.",
        )
        .option(
          "--org <slug>",
          "ctxpipe organization slug (required when not interactive)",
        )
        .option(
          "--base-url <url>",
          `ctxpipe app origin for auth and MCP (default: ${DEFAULT_BASE_URL})`,
          DEFAULT_BASE_URL,
        )
        .option(
          "--scope <repo|user|both>",
          "Where to apply setup: this repo, your user account, or both (required when not interactive)",
        )
        .option(
          "--agents <names>",
          `Comma-separated client ids (${CLIENTS.join(", ")}). Repeatable; merged with --agent and --client.`,
          collectList,
          [] as string[],
        )
        .option(
          "--agent <names>",
          "Alias for --agents (same comma-separated / repeatable rules).",
          collectList,
          [] as string[],
        )
        .option(
          "--client <names>",
          "Alias for --agents (same comma-separated / repeatable rules).",
          collectList,
          [] as string[],
        )
        .option(
          "--dry-run",
          "Print planned changes without writing files",
          false,
        )
        .option(
          "--json",
          "Print machine-readable JSON (use with --non-interactive to apply; init only for apply summary)",
          false,
        )
        .option(
          "--no-mcp",
          "Skip MCP client configuration (still writes .ctxpipe/config.json)",
        )
        .option(
          "--memory",
          "Enable Markdown .ai/memory layout, capture skills/rule, and host hooks for selected agents",
        )
        .option(
          "--no-memory",
          "Skip local memory setup even if interactive selection would suggest it",
        )
        .option(
          "--keep-host-memory",
          "With --memory: keep Claude Code auto memory and Codex memories on (in this repo, and in your user settings at user or both scope)",
        )
        .option(
          "--keep-claude-instruction-files",
          "With --memory at user scope: leave the Claude Code setting that loads AGENTS.md beside CLAUDE.md as it is",
        )
        .addHelpText(
          "after",
          `
MCP auth:
  Default is OAuth: URL-only config for repo, user, or both. The client completes browser OAuth.
  --auth api-key writes a client-specific interpolation of CTXPIPE_API_KEY (not the secret) in the requested scope.
  ${MCP_API_KEY_MINT_HINT}
  Set CTXPIPE_API_KEY in the MCP client process; init and mcp add do not consume that variable.
`,
        ),
    ),
  ).action(async (rawOpts: Record<string, unknown>) => {
    const opts = rawOpts as {
      org?: string
      baseUrl: string
      scope?: string
      agents: string[]
      agent: string[]
      client: string[]
      dryRun: boolean
      json: boolean
      mcp: boolean
      memory?: boolean
      keepHostMemory?: boolean
      keepClaudeInstructionFiles?: boolean
      auth?: string
    }
    const agents = [
      ...(opts.agents ?? []),
      ...(opts.agent ?? []),
      ...(opts.client ?? []),
    ]
    await runInit({
      baseUrl: opts.baseUrl,
      org: opts.org,
      scope: opts.scope,
      agents,
      dryRun: opts.dryRun,
      json: opts.json,
      nonInteractive: resolveNonInteractive(rawOpts),
      mcp: opts.mcp,
      memory: opts.memory,
      keepHostMemory: opts.keepHostMemory,
      keepClaudeInstructionFiles: opts.keepClaudeInstructionFiles,
      auth: opts.auth,
    })
  })

  const doctor = program
    .command("doctor")
    .description(
      "Print environment diagnostics (Node version, cwd, detected client CLIs).",
    )
    .option("--json", "Print diagnostics as JSON", false)
    .action((rawOpts: Record<string, unknown>) => {
      const opts = rawOpts as { json: boolean }
      runDoctor({ json: opts.json })
    })

  doctor
    .command("mcp")
    .description(
      "Check a ctxpipe origin: status, UI, OAuth discovery, MCP challenge, OpenAPI, and an MCP read with CTXPIPE_API_KEY.",
    )
    .requiredOption("--url <url>", "ctxpipe MCP URL, including /mcp")
    .option("--timeout <ms>", "Per-request timeout in milliseconds", "10000")
    .option("--json", "Print diagnostics as JSON", false)
    .addHelpText(
      "after",
      `
This command runs the target checks of the origin of --url: /.status, the UI,
the OAuth protected-resource and authorization-server metadata, the
unauthenticated Bearer challenge of /mcp, and the OpenAPI spec. If
CTXPIPE_API_KEY is set in this process, it also reads through MCP with
x-api-key (tools/list and a list_workspaces call).
It does not run browser OAuth or test STDIO servers. Without CTXPIPE_API_KEY,
a successful result means the endpoint is ready for OAuth, not that
authenticated tools work.
`,
    )
    .action(async (rawOpts: Record<string, unknown>) => {
      const opts = rawOpts as {
        url: string
        timeout: string
        json: boolean
      }
      const timeoutMs = Number(opts.timeout)
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw new Error("--timeout must be a positive integer")
      }
      await runMcpDoctor({
        url: opts.url,
        timeoutMs,
        json: opts.json,
      })
    })

  const mcp = program
    .command("mcp")
    .description("MCP-only commands for ctxpipe.")

  addMcpAuthOptions(
    addNonInteractiveOption(
      mcp
        .command("add")
        .description(
          "Configure ctxpipe MCP for one or more clients without re-running full init.",
        )
        .addOption(
          new Option(
            "--org <slug>",
            "Deprecated and ignored. Kept so old scripts still work.",
          ).hideHelp(),
        )
        .option(
          "--base-url <url>",
          `ctxpipe app origin for MCP URL (default: ${DEFAULT_BASE_URL})`,
          DEFAULT_BASE_URL,
        )
        .option(
          "--scope <repo|user|both>",
          "Where to write MCP config: repo, user, or both (required when not interactive)",
        )
        .option(
          "--client <names>",
          "Comma-separated client ids. Repeatable; merged with --clients.",
          collectList,
          [] as string[],
        )
        .option(
          "--clients <names>",
          "Alias for --client (same comma-separated / repeatable rules).",
          collectList,
          [] as string[],
        )
        .option(
          "--dry-run",
          "Print planned changes without writing files",
          false,
        )
        .option(
          "--json",
          "Print machine-readable JSON (use with --non-interactive to apply)",
          false,
        )
        .addHelpText(
          "after",
          `
MCP auth:
  Default is OAuth: URL-only config for repo, user, or both. The client completes browser OAuth.
  --auth api-key writes a client-specific interpolation of CTXPIPE_API_KEY (not the secret) in the requested scope.
  ${MCP_API_KEY_MINT_HINT}
  Set CTXPIPE_API_KEY in the MCP client process; init and mcp add do not consume that variable.
`,
        ),
    ),
  ).action(async (rawOpts: Record<string, unknown>) => {
    const opts = rawOpts as {
      baseUrl: string
      scope?: string
      client: string[]
      clients: string[]
      dryRun: boolean
      json: boolean
      auth?: string
    }
    const clients = [...(opts.client ?? []), ...(opts.clients ?? [])]
    await runMcpAdd({
      baseUrl: opts.baseUrl,
      scope: opts.scope,
      clients,
      dryRun: opts.dryRun,
      json: opts.json,
      nonInteractive: resolveNonInteractive(rawOpts),
      auth: opts.auth,
    })
  })

  const auth = program
    .command("auth")
    .description(
      "Manage setup credentials or a separate Workspace read grant (--mcp).",
    )

  auth
    .command("login")
    .option("--mcp", "Authorize CLI reads through MCP instead of setup")
    .description(
      "Sign in with a browser/device code and store credentials for setup commands.",
    )
    .option(
      "--base-url <url>",
      `ctxpipe app origin for auth (default: ${DEFAULT_BASE_URL})`,
      DEFAULT_BASE_URL,
    )
    .action(async (rawOpts: Record<string, unknown>) => {
      const opts = rawOpts as { baseUrl: string }
      if (rawOpts.mcp) return mcpLogin(opts.baseUrl, keychain)
      await runAuthLogin({ baseUrl: opts.baseUrl })
    })

  auth
    .command("whoami")
    .description(
      "Show whether you are signed in for setup and which user the server reports.",
    )
    .option(
      "--base-url <url>",
      `ctxpipe app origin (default: ${DEFAULT_BASE_URL})`,
      DEFAULT_BASE_URL,
    )
    .option("--json", "Print status as JSON", false)
    .action(async (rawOpts: Record<string, unknown>) => {
      const opts = rawOpts as { baseUrl: string; json: boolean }
      await runAuthWhoami({ baseUrl: opts.baseUrl, json: opts.json })
    })

  auth
    .command("logout")
    .option(
      "--mcp",
      "Forget the local CLI read grant instead of setup credentials",
    )
    .description("Remove locally stored setup credentials for this base URL.")
    .option(
      "--base-url <url>",
      `ctxpipe app origin (default: ${DEFAULT_BASE_URL})`,
      DEFAULT_BASE_URL,
    )
    .option("--json", "Print status as JSON", false)
    .action(async (rawOpts: Record<string, unknown>) => {
      const opts = rawOpts as { baseUrl: string; json: boolean }
      if (rawOpts.mcp) return mcpLogout(opts.baseUrl, opts.json, keychain)
      await runAuthLogout({ baseUrl: opts.baseUrl, json: opts.json })
    })

  const memory = program
    .command("memory")
    .description(
      "Markdown-only local agent memory under .ai/memory with candidate capture hooks.",
    )

  addNonInteractiveOption(
    memory
      .command("init")
      .description(
        "Seed .ai/memory layout, capture skills/rule, and install host hooks for selected agents (no remote ctxpipe MCP).",
      )
      .option(
        "--org <slug>",
        "ctxpipe organization slug (optional; stored in .ctxpipe/config.json)",
      )
      .option(
        "--base-url <url>",
        `ctxpipe app origin for auth (default: ${DEFAULT_BASE_URL})`,
        DEFAULT_BASE_URL,
      )
      .option(
        "--scope <repo|user|both>",
        "Where to install host hooks (non-interactive default: repo)",
      )
      .option(
        "--agents <names>",
        "Comma-separated client ids. Repeatable; merged with --agent and --client.",
        collectList,
        [] as string[],
      )
      .option(
        "--agent <names>",
        "Alias for --agents.",
        collectList,
        [] as string[],
      )
      .option(
        "--client <names>",
        "Alias for --agents.",
        collectList,
        [] as string[],
      )
      .option(
        "--capture-script <path>",
        "A script of the repository that runs the CLI for the hooks and the capture commands (for example to pin its version); stored in .ctxpipe/config.json",
      )
      .option(
        "--keep-host-memory",
        "Keep Claude Code auto memory and Codex memories on, in this repo and at user or both scope in your user settings (by default init turns them off, so that .ai/memory is the one agent memory)",
      )
      .option(
        "--keep-claude-instruction-files",
        "At user scope: leave the Claude Code setting that loads AGENTS.md beside CLAUDE.md as it is (by default init sets it in ~/.claude/settings.json)",
      )
      .option("--dry-run", "Print planned changes without writing files", false)
      .option(
        "--json",
        "Print machine-readable JSON (use with --non-interactive to apply)",
        false,
      ),
  ).action(async (rawOpts: Record<string, unknown>) => {
    const opts = rawOpts as {
      org?: string
      baseUrl: string
      scope?: string
      captureScript?: string
      keepHostMemory?: boolean
      keepClaudeInstructionFiles?: boolean
      agents: string[]
      agent: string[]
      client: string[]
      dryRun: boolean
      json: boolean
    }
    const agents = [
      ...(opts.agents ?? []),
      ...(opts.agent ?? []),
      ...(opts.client ?? []),
    ]
    await runMemoryInit({
      baseUrl: opts.baseUrl,
      org: opts.org,
      scope: opts.scope,
      captureScript: opts.captureScript,
      keepHostMemory: opts.keepHostMemory,
      keepClaudeInstructionFiles: opts.keepClaudeInstructionFiles,
      agents,
      dryRun: opts.dryRun,
      json: opts.json,
      nonInteractive: resolveNonInteractive(rawOpts),
    })
  })

  const capture = memory
    .command("capture")
    .description(
      "Candidate capture pipeline invoked by host hooks (observe/judge/digest).",
    )

  capture
    .command("observe")
    .description(
      "Classify stdin JSON from a host hook and append candidates under .ai/memory/events/ (fail-open).",
    )
    .requiredOption("--host <name>", `Host id: ${CLIENTS.join(" | ")}`)
    .option("--event <type>", "Host event type", "unknown")
    .action(async (rawOpts: Record<string, unknown>) => {
      const opts = rawOpts as { host: string; event: string }
      await runMemoryCaptureObserve({ host: opts.host, event: opts.event })
    })

  capture
    .command("judge")
    .description(
      "Judge the capture events of one Claude Code or Codex session with a small model of the host, after the turn (started detached by the observe hook; fail-open).",
    )
    .addOption(
      new Option("--host <host>", "The host of the session")
        .choices(["claude", "codex"])
        .makeOptionMandatory(),
    )
    .requiredOption("--session <id>", "The session id of the hook payload")
    .action(async (rawOpts: Record<string, unknown>) => {
      const opts = rawOpts as { host: string; session: string }
      await runMemoryCaptureJudge(opts)
    })

  capture
    .command("digest")
    .description(
      "Print each open memory candidate as one ready line for an agent's review (does not write durable Markdown).",
    )
    .option(
      "--host <host>",
      "With --route: only the candidates of this host (claude or codex), as the review line of a session names them",
    )
    .option(
      "--route <route>",
      "With --host: only the candidates of this provider route",
    )
    .action(async (opts: { host?: string; route?: string }) => {
      await runMemoryCaptureDigest(opts)
    })

  capture
    .command("summary")
    .description("Print the same digest as `memory capture digest`.")
    .action(async () => {
      await runMemoryCaptureDigest()
    })

  capture
    .command("finalize")
    .description(
      "Retired Stop hook of an older memory init: prints {} so that the turn ends.",
    )
    .option("--host <name>", "Ignored")
    .option("--event <type>", "Ignored")
    .action(async () => {
      await runMemoryCaptureFinalize()
    })

  capture
    .command("promote")
    .description(
      "Mark candidate ids as promoted into durable Markdown (open → promoted).",
    )
    .argument("<ids...>", "Candidate ids from capture digest")
    .action(async (ids: string[]) => {
      await runMemoryCapturePromote(ids)
    })

  capture
    .command("dismiss")
    .description(
      "Mark candidate ids as dismissed without promoting (open → dismissed).",
    )
    .argument("<ids...>", "Candidate ids from capture digest")
    .action(async (ids: string[]) => {
      await runMemoryCaptureDismiss(ids)
    })

  memory
    .command("status")
    .description("Report Markdown memory layout status for this repo.")
    .option(
      "--base-url <url>",
      `ctxpipe app origin (default: ${DEFAULT_BASE_URL})`,
      DEFAULT_BASE_URL,
    )
    .option("--json", "Print status as JSON", false)
    .action(async (rawOpts: Record<string, unknown>) => {
      const opts = rawOpts as { baseUrl: string; json: boolean }
      await runMemoryStatus({ baseUrl: opts.baseUrl, json: opts.json })
    })

  memory
    .command("doctor")
    .description(
      "Diagnose local Markdown memory setup (layout, indexes, events).",
    )
    .option(
      "--base-url <url>",
      `ctxpipe app origin (default: ${DEFAULT_BASE_URL})`,
      DEFAULT_BASE_URL,
    )
    .option("--json", "Print diagnostics as JSON", false)
    .action(async (rawOpts: Record<string, unknown>) => {
      const opts = rawOpts as { baseUrl: string; json: boolean }
      await runMemoryDoctor({ baseUrl: opts.baseUrl, json: opts.json })
    })

  memory
    .command("stop")
    .description(
      "No-op compatibility command (no local memory runtime in Markdown-only mode).",
    )
    .option("--json", "Print result as JSON", false)
    .action(async (rawOpts: Record<string, unknown>) => {
      const opts = rawOpts as { json: boolean }
      await runMemoryStop({ json: opts.json })
    })

  // CLI 0.2.0 wrote hooks and MCP entries that call these commands; 0.3.0
  // removed them. They now repair the repository (see runLegacyMemoryRepair).
  for (const name of ["mcp", "hook"] as const) {
    memory
      .command(name, { hidden: true })
      .description("Removed in 0.3.0. Repairs a 0.2.0 memory setup.")
      .argument("[args...]")
      .allowUnknownOption()
      .action(async () => {
        await runLegacyMemoryRepair(name)
      })
  }

  addReadCommands(program, keychain)
  addAwsCommands(program, argv)

  if (argv.length === 0) {
    program.outputHelp()
    return
  }

  try {
    await program.parseAsync(argv, { from: "user" })
  } catch (err) {
    if (err instanceof HandledExit) return
    throw err
  }
}
