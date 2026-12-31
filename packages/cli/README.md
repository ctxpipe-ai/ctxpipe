# ctxpipe CLI

Search Workspaces, read sources and connect agents to ctxpipe. Run the setup commands with **`npx ctxpipe`** (no global install required).

To deploy ctxpipe to AWS, follow the runbook [Deploy ctxpipe to AWS with an agent](https://docs.ctxpipe.ai/docs/self-hosting/deployment/aws-agent). It uses the `ctxpipe aws` commands (`init`, `doctor`, `deploy`, `verify`), and it tells where and how to run them safely.

## Read a Workspace

Use Node.js 22.12 or later. Open the URL from `auth login` on this computer. Select the organizations that the CLI can read.

```sh
npm install --global --ignore-scripts ctxpipe
ctxpipe auth login --mcp
ctxpipe workspaces
ctxpipe search "Why do we retry failed payments?"
ref=$(ctxpipe search "Why do we retry failed payments?" --json | jq -r '.hits[0].ref')
ctxpipe read -- "$ref"
```

Pass a ref from a result as a quoted variable, because your shell can run a command in a file name. Use `--org` and `--workspace` when more than one is available. For a self-hosted deployment, add `--base-url https://app.example.com` to each command.

The CLI keeps this grant in the OS keychain. On Linux, it requires Secret Service. Use `auth logout --mcp` to remove the local grant. A read uses `CTXPIPE_API_KEY` first when you set it, and then needs `--base-url`. Use the installed `ctxpipe` for reads: in a checkout, `npx` can start a program of that repository. Setup and agent clients have separate credentials.

See the [CLI guide](https://docs.ctxpipe.ai/docs/mcp/cli) for code search, links, CI and the [optional agent skill](skills/ctxpipe-read/SKILL.md).

## Human setup

```bash
npx ctxpipe init
```

This opens an interactive wizard with repo/global setup scope selection, detected agent defaults, multi-select client setup, and a final change summary before anything is written.

If no organization is supplied, the wizard signs you in with a browser/device-code flow, loads your ctxpipe organizations, and lets you choose one. MCP clients still perform their own OAuth later when they first use ctxpipe. Pass `--auth api-key` to write a client-specific interpolation of `CTXPIPE_API_KEY` (not the secret) into repo or user MCP config. Set `CTXPIPE_API_KEY` in the **MCP client** process; `init` and `mcp add` do not consume that variable. `npx ctxpipe doctor mcp` does send `x-api-key` when `CTXPIPE_API_KEY` is set in that process. GUI apps often do not inherit the shell that ran `npx ctxpipe` — see [Set CTXPIPE_API_KEY](https://docs.ctxpipe.ai/docs/mcp/api-keys#set-ctxpipe_api_key).

**Setup credentials:** the CLI stores setup-auth tokens in the **OS keychain** when available (`@napi-rs/keyring`). If the keychain cannot be used (headless Linux, unsupported environment), it falls back to a file under `~/.config/ctxpipe/` and prints a one-time notice to stderr.

Auth helpers:

```bash
npx ctxpipe auth login
npx ctxpipe auth whoami
npx ctxpipe auth logout
```

Use **`npx ctxpipe <command> --help`** for full flags (for example `npx ctxpipe init --help` lists `--base-url`, `--scope`, `--agents`, `--dry-run`, `--json`, `--non-interactive`, and `--no-mcp`).

## Agent and CI setup

```bash
npx ctxpipe init --org acme --agents codex,claude --scope repo --non-interactive
npx ctxpipe mcp add --client cursor --scope user --non-interactive
npx ctxpipe mcp add --client cursor --scope both --auth api-key --non-interactive
npx ctxpipe memory init --agents cursor --non-interactive
npx ctxpipe doctor --json
```

### Diagnose Streamable HTTP MCP

Run the doctor against the `/mcp` endpoint:

```bash
# Local host development
NODE_EXTRA_CA_CERTS="$HOME/.portless/ca.pem" \
  npx ctxpipe doctor mcp \
  --url "https://app.ctxpipe.localhost/mcp"

# Hosted or self-hosted deployment
npx ctxpipe doctor mcp \
  --url "https://app.example.com/mcp" \
  --json

# MCP read with an API key (reads CTXPIPE_API_KEY from this process)
CTXPIPE_API_KEY=ctxp_... npx ctxpipe doctor mcp \
  --url "https://app.example.com/mcp"
```

The command runs the target checks of the origin: `/.status`, the UI, the
RFC 9728 protected-resource metadata, the RFC 8414 authorization-server
metadata, the unauthenticated Bearer challenge of `/mcp`, and the OpenAPI spec.
If `CTXPIPE_API_KEY` is set in the doctor process, it also reads through MCP
with `x-api-key` (`tools/list` and a `list_workspaces` call), and a
`ready-for-api-key` result means that read passed. Without the variable, a
`ready-for-oauth` result means discovery is coherent. It does not prove that
browser OAuth works. The doctor does not accept bearer tokens and does not
test STDIO servers.

Each check result has the fields `id`, `status` (`pass`, `fail` or `skip`),
`detail` and, for some failures, `fix.say`. A failed check sets exit code 1.

For the authenticated part of the investigation, use the external,
version-pinned MCP Inspector:

```bash
npx @modelcontextprotocol/inspector@2.16.0
```

Connect it to `https://app.example.com/mcp` with the Streamable HTTP transport.
It runs OAuth, `tools/list`, and tool calls. The MCP Inspector is not bundled
into the `ctxpipe` package or the self-hosted backend.

### Target checks in code

The same checks are a library export, for a deploy pipeline or a test:

```ts
import { runTargetChecks } from "ctxpipe/checks"

const results = await runTargetChecks({
  baseUrl: "https://app.example.com",
  apiKey: process.env.CTXPIPE_API_KEY,
})
const failed = results.filter((result) => result.status === "fail")
```

### Local memory (Markdown-only)

```bash
npx ctxpipe memory init
npx ctxpipe memory init --agents cursor,claude --non-interactive
```

`memory init` seeds `.ai/memory/` (indexes, lessons, decisions, sessions, PRDs, gitignored `events/`), writes the memory instructions to `.agents/rules/ai-memory.md` with a pointer in `AGENTS.md`, installs the capture skills, and wires host hooks for the selected agents (`cursor`, `claude`, …). Hooks call:

```bash
npx ctxpipe memory capture observe --host <agent> --event <type>
```

Observe appends candidates under `.ai/memory/events/` (fail-open). In Claude Code and Codex, it writes each prompt that goes to the judge to a private inbox under `~/.cache/ctxpipe/capture/`. In Claude Code and Codex, a judge after the turn writes them, and a `Stop` hook keeps the end of the agent's reply for the judge. A personal candidate stays in the private inbox. Digest prints each open candidate as one ready line (`summary` prints the same); it does **not** write durable ADRs. No hook runs it: run it when you ask for a review, or from a scheduled review job. Agents promote via capture skills and update `index.md` files.

`memory init` also turns off Claude Code auto memory and Codex memories in the repository (`autoMemoryEnabled: false` in `.claude/settings.json`, `memories = false` under `[features]` in `.codex/config.toml`), so that `.ai/memory` is the one agent memory. At `--scope user` or `--scope both`, it sets the same values in `~/.claude/settings.json` and `~/.codex/config.toml`, and keeps a value that you set there. The repository setting reaches a checkout only when the checkout has the commit; the user setting reaches each new session at once. The wizard asks first; `--keep-host-memory` keeps them on. A `.codex/config.toml` with any other `features` form than a plain `[features]` table stays as it is, and init names the step. `memory doctor` reads the committed setting of each host, then the user setting when the repository sets nothing, and warns when it is on, not set, or not readable; an environment variable or another settings file on a machine can still change it.

By default, Claude Code skips `AGENTS.md` when the project has a `CLAUDE.md`, and only your user settings can change that ([Claude Code docs](https://code.claude.com/docs/en/memory#choose-which-instruction-files-load)). At user scope, `memory init` sets `"instructionFiles": "claude-md-and-agents-md"` under `pluginConfigs."cc-plugin-agents-md@builtin".options` in `~/.claude/settings.json`, so Claude Code loads `AGENTS.md` beside `CLAUDE.md`. A value that you set stays. The wizard asks first; `--keep-claude-instruction-files` skips the step. The pointer to the memory instructions is only in `AGENTS.md`. `memory doctor` reports in one line when a `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md` that does not import `@AGENTS.md` can make Claude Code skip it, and your user settings do not set the value.

Interactive `memory init` can optionally store an org slug; local Markdown memory works without login. Non-interactive mode defaults `--scope` to `repo` and does not require `--org`.

Full init with memory add-on (remote MCP + Markdown memory): `npx ctxpipe init --org acme --agents cursor --memory --non-interactive`.

## Contributing / repo checkout

From this monorepo, after `pnpm install` and `pnpm --filter ctxpipe build`, you can run `node packages/cli/bin/ctxpipe.js …` or `pnpm exec ctxpipe …` from the repo root if linked.

### Testing

```bash
pnpm --filter ctxpipe build
pnpm --filter ctxpipe test
```

The merge gate in [`ci.yaml`](../../.github/workflows/ci.yaml) runs the CLI tests on a PR when its selection reaches them.
