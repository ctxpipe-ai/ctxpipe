import type { SandboxProvider } from "@tanstack/ai-sandbox"
import { and, eq } from "drizzle-orm"

import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { getWorkspaceGithubReadToken } from "../../models/github-installation.js"
import { listServedRepositoryPins } from "../../models/workspace-source-state.js"
import { log } from "../../observability/logger.js"
import { resolvePlainGitRemote } from "../../services/git/plain-git-remote.js"
import {
  type AgentVaultAccess,
  AgentVaultUnavailableError,
  agentVaultAccess,
  openRunVault,
  type RunVault,
  type RunVaultRule,
  setRunVaultRules,
} from "./agent-vault.js"
import { GITHUB_PENDING_GUARD } from "./chat-runtime.js"
import { originUrlWithoutCredentials } from "./clone-credentials.js"
import type { WorkspaceRevision } from "./revision.js"
import { recordedRunGitToken, revokeRunGitTokens } from "./run-git-tokens.js"
import {
  githubCredentialRules,
  plainGitFetchRules,
} from "./sandbox-credential-rules.js"
import { wrapSandboxHandles } from "./sandbox-process-guards.js"

/** The `owner/name` of an exact HTTPS GitHub repository URL. */
function workspaceChatGithubRepository(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "github.com" ||
      parsed.port ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      return undefined
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
      parsed.pathname,
    )
    if (
      !match?.[1] ||
      !match[2] ||
      [match[1], match[2]].some((part) => part === "." || part === "..")
    )
      return undefined
    return `${match[1]}/${match[2]}`.toLowerCase()
  } catch {
    return undefined
  }
}

/**
 * The GitHub repositories a Docker run may read: the Workspace repository and
 * the served linked repositories on the same GitHub connection.
 */
export async function workspaceGithubReadScope(
  orgId: string,
  revision: WorkspaceRevision,
): Promise<string[]> {
  const connectionId = revision.remote.connectionId
  if (!connectionId) return []
  const linked = await withOrgDbContext(orgId, async (db) => {
    const [pins, bound] = await Promise.all([
      listServedRepositoryPins(db, {
        orgId,
        workspaceId: revision.workspaceId,
      }),
      db
        .select({ gitUrl: repositories.gitUrl })
        .from(repositories)
        .where(
          and(
            eq(repositories.orgId, orgId),
            eq(repositories.githubConnectionId, connectionId),
          ),
        ),
    ])
    const readable = new Set(bound.map((row) => row.gitUrl))
    return pins
      .filter((pin) => readable.has(pin.gitUrl))
      .map((pin) => ({ url: pin.gitUrl }))
  })
  return [
    ...new Set(
      [revision.remote.url, ...linked.map((entry) => entry.url)]
        .map(workspaceChatGithubRepository)
        .filter((name): name is string => !!name),
    ),
  ]
    .sort()
    .slice(0, 500)
}

/** A turn lasts at most this long. The sweep deletes an older run vault. */
export const RUN_VAULT_TTL_SECONDS = 2 * 60 * 60

/** A run vault whose GitHub read rules can come on first use. */
export type DockerRunVault = RunVault & {
  /**
   * Resolves when the vault holds the GitHub read rules. Call it before a
   * command that reaches GitHub. It mints at most once.
   */
  github: () => Promise<void>
}

/** The GitHub read rules of one run, minted on demand, and their revoke. */
function runGithubRules(input: {
  orgId: string
  conversationId: string
  label: string
  revision: WorkspaceRevision
  workspaceRepositoryOnly?: boolean
}) {
  return {
    mint: async () => {
      const connectionId = input.revision.remote.connectionId
      const names = input.workspaceRepositoryOnly
        ? [
            workspaceChatGithubRepository(input.revision.remote.url) ?? [],
          ].flat()
        : await workspaceGithubReadScope(input.orgId, input.revision)
      const token =
        connectionId && names.length > 0
          ? await recordedRunGitToken({
              orgId: input.orgId,
              conversationId: input.conversationId,
              label: input.label,
              mint: () =>
                getWorkspaceGithubReadToken(
                  input.orgId,
                  parseEnv(process.env as Record<string, string | undefined>),
                  { githubConnectionId: connectionId, repoFullNames: names },
                ),
            })
          : undefined
      return token ? githubCredentialRules(token) : []
    },
    revoke: () =>
      revokeRunGitTokens({
        orgId: input.orgId,
        conversationId: input.conversationId,
        prefixes: [`${input.label}:`],
      }),
  }
}

/**
 * Open the vault of one Docker run (a turn, a prepare, or a Workspace base
 * build). It holds a GitHub read token for the Workspace's read scope,
 * recorded under `label`. `close` deletes the vault (its proxy session stops
 * at once) and then revokes that token; the sweep revokes what a crash left.
 * Throws {@link AgentVaultUnavailableError} when the deployment has no Agent
 * Vault or it does not answer: Docker sandboxes never get a credential
 * instead.
 */
export async function openDockerRunVault(input: {
  orgId: string
  conversationId: string
  label: string
  revision: WorkspaceRevision
  /** Defaults to the deployment's (`AGENT_VAULT_ADDR`). */
  access?: AgentVaultAccess
  /**
   * What the proxy does with a host that no rule names. `deny` closes the
   * sandbox's egress to the rules (hosted AgentCore, ADR-049 amendment).
   */
  unmatchedHosts?: "passthrough" | "deny"
  /** Read only the Workspace repository, not the linked ones (a pool fill). */
  workspaceRepositoryOnly?: boolean
  /**
   * `lazy`: the vault opens with no GitHub rule, and `github` mints the
   * token and adds its rules on first use (CTX-1322). A prepare that runs no
   * Git network command then mints and revokes nothing.
   */
  github?: "now" | "lazy"
}): Promise<DockerRunVault> {
  const access = input.access ?? agentVaultAccess()
  if (!access)
    throw new AgentVaultUnavailableError(
      "Docker chat sandboxes need Agent Vault (AGENT_VAULT_ADDR is not set)",
    )
  const githubRules = runGithubRules(input)
  try {
    const lazy = input.github === "lazy"
    const vault = await openRunVault({
      access,
      runKey: `${input.conversationId}:${input.label}`,
      rules: lazy ? [] : await githubRules.mint(),
      ...(input.unmatchedHosts ? { unmatchedHosts: input.unmatchedHosts } : {}),
    })
    let github: Promise<void> | undefined
    return {
      ...vault,
      github: () => {
        github ??= lazy
          ? githubRules
              .mint()
              .then((rules) =>
                rules.length > 0 ? vault.addRules(rules) : undefined,
              )
          : Promise.resolve()
        return github
      },
      close: async () => {
        await vault.close()
        // A mint that a turn started can still run: its token is recorded
        // first, so the revoke finds it.
        await github?.catch(() => undefined)
        await githubRules.revoke()
      },
    }
  } catch (error) {
    await githubRules.revoke()
    throw error
  }
}

/**
 * The rules of one turn (or one prepare) in the session vault of a nitro
 * task (ADR-082, amendment of decision 11). The session vault lives as long
 * as its task, and holds only the rules of the turn that runs: `bind`
 * replaces the rules of the vault with the rules of this turn, and
 * `endRules` replaces them with none. The session vault never holds the
 * channel rule. Before `bind`, the rules wait in this object. The GitHub rules come on first use, as in a lazy
 * {@link openDockerRunVault}.
 *
 * On self-host, a Workspace can be a plain git repository, or a public
 * GitHub repository with no connection. `bind` then adds the rules that
 * fetch this one repository, with no credential, and `endSetup` removes
 * them before the agent gets its prompt: a Git fetch sends a body that no
 * rule checks (ADR-052, as for ingest).
 */
export function nitroTurnVault(input: {
  orgId: string
  conversationId: string
  label: string
  revision: WorkspaceRevision
  access: AgentVaultAccess
}): NitroTurnVault {
  const { access } = input
  const githubRules = runGithubRules(input)
  const rules = new Map<string, RunVaultRule>()
  let sessionId: string | undefined
  let ended: Promise<void> | undefined
  /** The names of the rules that only the setup of the sandbox needs. */
  let setupRules: string[] = []
  // One write at a time, in order, so that the last write holds each rule.
  let writes: Promise<void> = Promise.resolve()
  const write = () => {
    const session = sessionId
    if (!session) return Promise.resolve()
    const next = writes.then(() =>
      setRunVaultRules(access, session, [...rules.values()], { replace: true }),
    )
    writes = next.catch(() => undefined)
    return next
  }
  const addRules = async (added: RunVaultRule[]) => {
    // A mint that ends after the turn adds nothing.
    if (ended) return
    for (const rule of added) rules.set(rule.name, rule)
    await write()
  }
  let github: Promise<void> | undefined
  // Each call waits for the one write that removes the rules.
  const endRules = () => {
    ended ??= (async () => {
      rules.clear()
      await write().catch((error: unknown) =>
        log.warn({
          step: "agent-vault-turn-close",
          message: `Removing the rules of a turn from its session vault failed: ${String(error)}`,
        }),
      )
    })()
    return ended
  }
  return {
    addRules,
    github: () => {
      if (!input.revision.remote.connectionId) return Promise.resolve()
      github ??= githubRules
        .mint()
        .then((minted) => (minted.length > 0 ? addRules(minted) : undefined))
      return github
    },
    bind: async (id) => {
      const { url, connectionId } = input.revision.remote
      // The URL and its addresses pass the plain git policy first.
      const fetchRules =
        access.hosted?.selfHost && !connectionId
          ? plainGitFetchRules(
              await resolvePlainGitRemote(originUrlWithoutCredentials(url)),
            )
          : []
      // A turn that ended, also during the lookup, gives no rules to a
      // session. No await between this check and the session id.
      if (ended) throw new Error("The turn ended before it had its sandbox")
      for (const rule of fetchRules) rules.set(rule.name, rule)
      setupRules = fetchRules.map((rule) => rule.name)
      sessionId = id
      await write()
    },
    endSetup: async () => {
      if (ended || setupRules.length === 0) return
      for (const name of setupRules) rules.delete(name)
      setupRules = []
      await write()
    },
    endRules,
    close: async () => {
      await endRules()
      // No mint, no token: a turn that never reached GitHub revokes nothing.
      // A mint that the turn started can still run: its token is recorded
      // first, so the revoke finds it.
      if (!github) return
      await github.catch(() => undefined)
      await githubRules.revoke()
    },
  }
}

/** See {@link nitroTurnVault}. */
export type NitroTurnVault = Pick<DockerRunVault, "addRules" | "github"> & {
  /** Binds the turn to the session of its sandbox, and writes its rules. */
  bind: (sessionId: string) => Promise<void>
  /**
   * Removes the rules that only the setup needs. Call it before the agent
   * gets its prompt. It throws when the rules stay.
   */
  endSetup: () => Promise<void>
  /**
   * Leaves no rule in the session vault. Call it while the
   * turn still holds the conversation, so that it never removes the rules
   * of the next turn. Never throws.
   */
  endRules: () => Promise<void>
  /** {@link endRules} if not done, then revokes the GitHub token. Never throws. */
  close: () => Promise<void>
}

/** A command that runs Git and can reach a remote. */
const NETWORK_GIT = /\bgit\b[\s\S]*\b(?:clone|fetch|pull|push|ls-remote)\b/

/**
 * Wait for the vault's GitHub read rules before each sandbox command that
 * can reach GitHub: `git.clone`, `push` and `pull`, and each command that
 * runs Git with `clone`, `fetch`, `pull`, `push` or `ls-remote`. A command
 * with {@link GITHUB_PENDING_GUARD} runs first without the rules, and waits
 * for them only when it exits at a guard. A lazy vault (`github: "lazy"`)
 * then mints its token only when a command needs it. The agent's own
 * commands do not pass through the handle: a turn waits for the rules
 * before the agent starts.
 */
export function withGithubBeforeNetworkGit(
  provider: SandboxProvider,
  github: () => Promise<void>,
): SandboxProvider {
  let ready = false
  const rules = async () => {
    await github()
    ready = true
  }
  return wrapSandboxHandles(provider, (handle) => ({
    ...handle,
    process: {
      ...handle.process,
      exec: async (command, options) => {
        if (!ready && NETWORK_GIT.test(command)) {
          if (command.includes(GITHUB_PENDING_GUARD)) {
            const first = await handle.process.exec(command, {
              ...options,
              env: { ...options?.env, CTXPIPE_GITHUB_PENDING: "1" },
            })
            if (first.exitCode !== 75) return first
          }
          await rules()
        }
        return handle.process.exec(command, options)
      },
      spawn: async (command, options) => {
        if (!ready && NETWORK_GIT.test(command)) await rules()
        return handle.process.spawn(command, options)
      },
    },
    git: {
      ...handle.git,
      clone: async (input) => {
        await rules()
        return handle.git.clone(input)
      },
      push: async (dir) => {
        await rules()
        return handle.git.push(dir)
      },
      pull: async (dir) => {
        await rules()
        return handle.git.pull(dir)
      },
    },
  }))
}
