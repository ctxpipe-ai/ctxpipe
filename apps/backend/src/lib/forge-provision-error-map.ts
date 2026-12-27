import { FORGE_PRODUCT_NAMES, type ForgeProduct } from "./forge-app-manifest.js"

/** Stable codes stored on `connections.config.provisionErrorCode` (and UI copy). */
const FORGE_PROVISION_ERROR_CODES = [
  "forge_missing_operator_email",
  "forge_auth_failed",
  "forge_developer_space_noninteractive",
  "forge_developer_space_ensure_failed",
  "forge_lint_failed",
  "forge_deploy_forbidden",
  "confluence_install_forbidden",
  "confluence_install_site",
  "network",
  "unknown",
] as const

export type ForgeProvisionErrorCode =
  (typeof FORGE_PROVISION_ERROR_CODES)[number]

const patterns: Array<{
  code: ForgeProvisionErrorCode
  test: (s: string) => boolean
}> = [
  {
    code: "network",
    test: (s) =>
      /ENOTFOUND|ETIMEDOUT|ECONNREFUSED|fetch failed|getaddrinfo/i.test(s),
  },
  {
    code: "forge_developer_space_noninteractive",
    test: (s) =>
      /Prompts can not be meaningfully rendered in non-TTY|Failed to fetch or select Developer Space/i.test(
        s,
      ),
  },
  {
    code: "forge_auth_failed",
    test: (s) =>
      /401|unauthori[sz]ed|not authenticated|\binvalid[^\n]{0,120}\btoken\b|The API token on your machine is no longer valid|token on your machine is no longer valid|expired token|authenticate.*fail/i.test(
        s,
      ),
  },
  {
    code: "forge_deploy_forbidden",
    test: (s) =>
      /deploy.*forbidden|cannot deploy|403.*deploy|permission.*deploy/i.test(s),
  },
  {
    code: "confluence_install_forbidden",
    test: (s) =>
      /install.*forbidden|403.*install|not allowed to install|admin/i.test(s),
  },
  {
    code: "confluence_install_site",
    test: (s) =>
      /site.*not found|invalid site|unknown host|-s flag|confluence site/i.test(
        s,
      ),
  },
  {
    code: "forge_lint_failed",
    test: (s) => /lint|eslint|invalid manifest|Bundling failed/i.test(s),
  },
]

export function mapForgeCliOutputToErrorCode(
  exitCode: number,
  combinedStderr: string,
): ForgeProvisionErrorCode {
  if (exitCode === 0) {
    // Should not map success
    return "unknown"
  }
  const s = combinedStderr
  for (const { code, test } of patterns) {
    if (test(s)) return code
  }
  return "unknown"
}

export function userMessageForProvisionError(
  code: ForgeProvisionErrorCode,
  product: ForgeProduct = "confluence",
): string {
  const productName = FORGE_PRODUCT_NAMES[product]
  switch (code) {
    case "forge_missing_operator_email":
      return "Forge CLI needs the token owner’s Atlassian email — it is required on the provision form"
    case "forge_auth_failed":
      return "Check Forge scoped API token (App: Forge) at id.atlassian.com"
    case "forge_developer_space_noninteractive":
      return "Forge cannot assign a Developer Space without a terminal; use the hosted Forge install URL, register once locally then store the app ID, or retry when Atlassian’s CLI skips that prompt"
    case "forge_developer_space_ensure_failed":
      return "Could not ensure the Ctxpipe Developer Space in Atlassian — use the same Atlassian account email as FORGE_EMAIL with the Forge API token (Forge CLI-style Basic auth); check token scopes"
    case "forge_lint_failed":
      return "Bundled app invalid — contact support with the job id"
    case "forge_deploy_forbidden":
      return "This Atlassian user cannot deploy this app"
    case "confluence_install_forbidden":
      return product === "jira"
        ? "This Atlassian account cannot install apps on the Jira site. Use the account of a Jira admin, then try again."
        : `Account cannot install on this ${productName} site (admin may be required)`
    case "confluence_install_site":
      return `Check site host and that ${productName} is on this cloud site`
    case "network":
      return "Cannot reach Atlassian (firewall or DNS)"
    default:
      return "Try again; contact support with the job id if it keeps failing"
  }
}
