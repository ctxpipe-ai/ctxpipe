import { type Command, InvalidArgumentError, Option } from "commander"

import { rpcResult } from "../checks/rpc.js"
import { DEFAULT_BASE_URL } from "../constants.js"
import { packageVersion } from "../version.js"
import { isObject } from "./json.js"
import { readOrigin, readToken, type Keychain } from "./login.js"
import { renderResult, stripControls, type ReadTool } from "./output.js"

function positive(value: string) {
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < 1
  )
    throw new InvalidArgumentError("Give a positive integer.")
  return Number(value)
}

type Options = Record<
  string,
  string | number | boolean | string[] | undefined
> & {
  baseUrl?: string
  json?: boolean
}

async function callTool(
  tool: ReadTool,
  args: Record<string, unknown>,
  options: Options,
  keychain: Keychain,
) {
  let credential = ""
  function redact(value: string) {
    return credential ? value.replaceAll(credential, "[redacted]") : value
  }
  function redactJson(value: unknown): unknown {
    if (typeof value === "string") return redact(value)
    if (Array.isArray(value)) return value.map(redactJson)
    if (!isObject(value)) return value
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        redact(key),
        redactJson(item),
      ]),
    )
  }
  function fail(code: string, message: string, retryable = false) {
    const error = { code: redact(code), message: redact(message), retryable }
    console.error(
      options.json
        ? JSON.stringify({ error })
        : redact(stripControls(`ctxpipe: ${error.code}: ${error.message}`)),
    )
    process.exitCode = 1
  }
  try {
    const key = process.env.CTXPIPE_API_KEY?.trim()
    // A key does not say which deployment made it, so no default origin gets it.
    if (key && !options.baseUrl)
      return fail(
        "base_url_required",
        `Give --base-url with CTXPIPE_API_KEY. For hosted ctxpipe, use --base-url ${DEFAULT_BASE_URL}.`,
      )
    const origin = readOrigin(options.baseUrl ?? DEFAULT_BASE_URL)
    credential = key ?? (await readToken(origin, keychain))
    if (!/^[!-~]+$/.test(credential))
      return fail("invalid_credential", "Check the API key or sign in again.")
    const auth: Record<string, string> = key
      ? { "x-api-key": key }
      : { authorization: `Bearer ${credential}` }
    const client = { name: "ctxpipe-cli", version: packageVersion }
    // ctxpipe serves stateless MCP. One read takes one POST, with no discovery probe.
    const response = await fetch(new URL("/mcp", origin), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...auth,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: tool,
          arguments: args,
          _meta: { "io.modelcontextprotocol/clientInfo": client },
        },
      }),
    })
    if (!response.ok) {
      const status = response.status
      const hint =
        status === 401
          ? "Check CTXPIPE_API_KEY or run ctxpipe auth login --mcp."
          : status >= 300 && status < 400
            ? "Refused a redirect. Check --base-url."
            : status === 429
              ? "Wait for the rate limit to reset."
              : "Check the origin and your access."
      return fail(
        `http_${status}`,
        `MCP returned HTTP ${status}. ${hint}`,
        status === 429 || status >= 500,
      )
    }
    const result = await rpcResult(response, 1, tool)
    if (result.isError) {
      const error = isObject(result._meta)
        ? result._meta["ai.ctxpipe/error"]
        : undefined
      if (
        isObject(error) &&
        typeof error.code === "string" &&
        typeof error.message === "string"
      )
        return fail(error.code, error.message, error.retryable === true)
      const text = Array.isArray(result.content) ? result.content[0] : undefined
      return fail(
        "tool_error",
        isObject(text) && typeof text.text === "string"
          ? text.text
          : "Check the command arguments.",
      )
    }
    if (!isObject(result.structuredContent))
      throw new Error("No structured result.")
    console.log(
      options.json
        ? JSON.stringify(redactJson(result.structuredContent))
        : redact(renderResult(tool, result.structuredContent)),
    )
  } catch (error) {
    if (
      error instanceof TypeError ||
      (error instanceof Error && error.name === "TimeoutError")
    )
      return fail(
        "network_error",
        "Check --base-url, the TLS certificate and network access. Try again.",
        true,
      )
    if (error instanceof SyntaxError)
      return fail(
        "invalid_response",
        "Expected an MCP response. Check --base-url.",
      )
    return fail(
      "cli_error",
      error instanceof Error ? error.message : "The read failed.",
    )
  }
}

export function addReadCommands(program: Command, keychain: Keychain) {
  function command(usage: string, description: string) {
    return program
      .command(usage)
      .description(description)
      .option("--org <slug>", "Organization slug")
      .option("--workspace <slug>", "Workspace slug")
      .option(
        "--base-url <url>",
        `ctxpipe origin. Required with CTXPIPE_API_KEY, else ${DEFAULT_BASE_URL}`,
      )
      .option("--json", "Print the structured result as JSON")
  }
  function page(cmd: Command) {
    return cmd
      .option("--limit <number>", "Results per page", positive)
      .option("--cursor <token>", "Continue from a previous page")
  }
  function branch(cmd: Command) {
    return cmd.option("--branch <name>", "Workspace branch")
  }
  function code(cmd: Command) {
    return page(cmd)
      .option("--language <name>", "Language of the code")
      .option(
        "--repositories <handles...>",
        "Search only these linked repositories",
      )
      .option(
        "--exclude-repositories <handles...>",
        "Skip these local repositories",
        [],
      )
  }
  function run(
    tool: ReadTool,
    { baseUrl, json, ...args }: Options,
    values: Record<string, unknown> = {},
  ) {
    return callTool(tool, { ...args, ...values }, { baseUrl, json }, keychain)
  }

  command(
    "workspaces",
    "List accessible Workspaces or inspect one with --workspace.",
  )
    .option("--cursor <token>", "Continue from a previous page")
    .action((options: Options) => run("list_workspaces", options))
  branch(
    page(
      command(
        "search <query>",
        "Search issues, discussions, docs and decisions.",
      ),
    ),
  )
    .option(
      "--updated-after <timestamp>",
      "Only items updated after this ISO 8601 timestamp",
    )
    .option("--path-prefix <path>", "Limit results to a path")
    .option("--kinds <kinds...>", "Limit results to these kinds")
    .option("--sources <sources...>", "Limit results to these sources")
    .action((query: string, options: Options) =>
      run("search_knowledge", options, { query }),
    )
  branch(
    command(
      "read <refs...>",
      "Open up to eight refs. Line ranges require one ref.",
    ),
  )
    .option("--start-line <number>", "First line to read", positive)
    .option("--end-line <number>", "Last line to read", positive)
    .action((refs: string[], options: Options) =>
      run("read_file", options, { refs }),
    )
  branch(
    page(
      command(
        "follow <seeds...>",
        "Follow links from one or more knowledge refs.",
      ),
    ),
  )
    .option("--query <question>", "Rank linked items by this question")
    .addOption(
      new Option("--intent <intent>").choices([
        "why",
        "ownership",
        "change",
        "dependencies",
        "structure",
        "provenance",
        "general",
      ]),
    )
    .action((seeds: string[], options: Options) =>
      run("follow_links", options, { seeds }),
    )
  page(
    command(
      "history <path>",
      "Find the pull requests that changed a file or a folder, and why.",
    ),
  )
    .option("--repository <handle>", "Linked repository of the path")
    .action((path: string, options: Options) =>
      run("file_history", options, { path }),
    )
  code(
    command(
      "code <query>",
      "Search linked repositories. Structural search requires --language.",
    ),
  )
    .addOption(
      new Option("--mode <mode>")
        .choices(["literal", "regex", "structural"])
        .default("literal"),
    )
    .option("--path-glob <pattern>", "Limit matches by path")
    .option("--case-sensitive", "Match case exactly")
    .action((query: string, options: Options) =>
      run("search_code", options, { query }),
    )
  code(
    command(
      "symbol <symbol>",
      "Find definitions, references, callers or callees.",
    ),
  )
    .addOption(
      new Option("--relation <relation>")
        .choices(["definition", "references", "callers", "callees"])
        .default("definition"),
    )
    .option("--file-path <path>", "File that contains the symbol")
    .action((symbol: string, options: Options) =>
      run("find_symbol", options, { symbol }),
    )
  branch(
    page(
      command("ls [path]", "List a Workspace folder or a linked repository."),
    ),
  )
    .option("--repository <handle>", "Linked repository")
    .option("--depth <number>", "Folder depth", positive)
    .option("--glob <pattern>", "List only files that match this glob")
    .action((path: string | undefined, options: Options) =>
      run("list_files", options, { path }),
    )
}
