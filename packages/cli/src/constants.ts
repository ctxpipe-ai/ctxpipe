export const DEFAULT_BASE_URL = "https://app.ctxpipe.ai"
export const AUTH_CLIENT_ID = "ctxpipe-cli"
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"

export const CLIENTS = [
  "codex",
  "claude",
  "cursor",
  "opencode",
  "vscode",
  "gemini",
  "cline",
  "antigravity",
] as const

export type Client = (typeof CLIENTS)[number]
export type Scope = "repo" | "user" | "both"

export const MCP_AUTH_MODES = ["oauth", "api-key"] as const
export type McpAuthMode = (typeof MCP_AUTH_MODES)[number]

/** Dashboard screens where the user mints keys. */
export const MCP_API_KEY_MINT_HINT =
  "Mint organisation keys in Organisation settings; personal keys remain under User account."

export const CLIENT_LABELS: Record<Client, string> = {
  codex: "Codex",
  claude: "Claude Code",
  cursor: "Cursor",
  opencode: "OpenCode",
  vscode: "VS Code / Copilot",
  gemini: "Gemini CLI",
  cline: "Cline",
  antigravity: "Antigravity",
}

/**
 * The editor extension of an agent that can run with no command on the PATH,
 * and the editors (their folder in the home directory) that can hold it.
 */
export const CLIENT_EXTENSIONS: Partial<
  Record<Client, { id: string; editors: string[] }>
> = {
  // GitHub Copilot Chat gives agent mode in VS Code.
  vscode: {
    id: "GitHub.copilot-chat",
    editors: [".vscode", ".vscode-insiders"],
  },
  antigravity: {
    id: "Google.google-antigravity",
    editors: [".vscode", ".vscode-insiders"],
  },
  cline: {
    id: "saoudrizwan.claude-dev",
    editors: [
      ".vscode",
      ".vscode-insiders",
      ".cursor",
      ".windsurf",
      ".vscode-oss",
    ],
  },
}

/**
 * The data folders (in the home directory) of an agent that may have no
 * command on the PATH: the Antigravity app, CLI and IDE. The CLI installer
 * puts `agy` in ~/.local/bin, which is often not on the PATH.
 */
export const CLIENT_FOLDERS: Partial<Record<Client, string[]>> = {
  antigravity: [
    ".gemini/antigravity",
    ".gemini/antigravity-cli",
    ".gemini/antigravity-ide",
  ],
}

export const CLIENT_COMMANDS: Record<Client, string> = {
  codex: "codex",
  claude: "claude",
  cursor: "cursor",
  opencode: "opencode",
  vscode: "code",
  gemini: "gemini",
  cline: "cline",
  antigravity: "agy",
}
