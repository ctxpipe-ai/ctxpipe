import { createHash } from "node:crypto"
import { lookup } from "node:dns/promises"
import { readFile } from "node:fs/promises"
import { isIP } from "node:net"

import {
  AgentVault,
  buildProxyEnv,
  type ServiceInput,
} from "@infisical/agent-vault-sdk"
import type { SandboxHandle } from "@tanstack/ai-sandbox"

import { isPublicAddress } from "../../../../../shared/plain-git.js"
import { sandboxProxyHostSchema } from "../../config/env.js"
import { isSelfHost } from "../../config/self-host.js"
import { log } from "../../observability/logger.js"
import { isHostedProvider, isOwnCallbackHost } from "./sandbox-callback-host.js"
import type { SandboxCredentialRule } from "./sandbox-credential-rules.js"

/**
 * Agent Vault (Infisical, open source) adds the credentials of Docker
 * sandboxes in flight. A sandbox gets only a proxy token; the vault of its
 * run holds each credential and the rule that adds it. The deployment runs
 * Agent Vault and generates its owner password; the backend registers the
 * owner while the instance has none, and logs in after that.
 */

/** The owner account of the backend. The address is never sent mail. */
const OWNER_EMAIL = "backend@agent-vault.ctxpipe.internal"
const RUN_VAULT_PREFIX = "ctxpipe-run-"
const REQUEST_TIMEOUT_MS = 10_000

/** Where a sandbox finds the proxy's CA certificate. */
const SANDBOX_PROXY_CA_PATH = "/tmp/ctxpipe-proxy-ca.pem"

/** Agent Vault is not configured or does not answer: Docker chat fails closed. */
export class AgentVaultUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "AgentVaultUnavailableError"
  }
}

export type AgentVaultAccess = {
  /** The API, for example `http://agent-vault:14321`. */
  address: string
  /**
   * The proxy's host that sandboxes connect to, when it is not derived from the
   * API's host: `AGENT_VAULT_SANDBOX_PROXY_HOST` (on AWS, the Agent Vault
   * endpoint in the sandbox VPC), or an address on a test network. The port
   * is the one Agent Vault reports.
   */
  proxyHost?: string
  ownerPassword: () => Promise<string>
  /** AgentCore and nitro only; see {@link hostedRules}. */
  hosted?: {
    /** A customer runs this ctxpipe, with nitro sandboxes (`isSelfHost`). */
    selfHost?: boolean
    /** True for the backend's own callback name. */
    isCallbackHost: (hostname: string) => boolean
    /** Each address of a host name. Tests give their own answers. */
    lookup: (hostname: string) => Promise<string[]>
  }
}

/**
 * The deployment's Agent Vault, or undefined when it has none. Compose gives
 * the owner password as a file on a shared volume; AWS gives it as a value
 * from Secrets Manager.
 */
export function agentVaultAccess(
  env: Record<string, string | undefined> = process.env,
): AgentVaultAccess | undefined {
  const address = env.AGENT_VAULT_ADDR?.trim()
  if (!address) return undefined
  const value = env.AGENT_VAULT_OWNER_PASSWORD?.trim()
  const file = env.AGENT_VAULT_OWNER_PASSWORD_FILE?.trim()
  const proxyHost = sandboxProxyHostSchema.parse(
    env.AGENT_VAULT_SANDBOX_PROXY_HOST,
  )
  return {
    address: address.replace(/\/$/, ""),
    ...(isHostedProvider(env.SANDBOX_PROVIDER?.trim())
      ? {
          hosted: {
            selfHost: isSelfHost(env),
            isCallbackHost: isOwnCallbackHost(env),
            lookup: async (hostname: string) =>
              (await lookup(hostname, { all: true, verbatim: true })).map(
                (answer) => answer.address,
              ),
          },
        }
      : {}),
    ...(proxyHost ? { proxyHost } : {}),
    ownerPassword: async () => {
      if (value) return value
      if (!file)
        throw new AgentVaultUnavailableError(
          "The Agent Vault owner password is not configured",
        )
      return (await readFile(file, "utf8")).trim()
    },
  }
}

/**
 * A rule of a run vault. A rule with a null `authorization` allows its
 * exact host and path with no credential (a public plain git repository,
 * CTX-815).
 */
export type RunVaultRule = Omit<SandboxCredentialRule, "authorization"> & {
  authorization: string | null
}

export type RunVault = {
  name: string
  /** The sandbox's environment: proxy session and CA trust. No credential. */
  env: Record<string, string>
  /** The proxy's CA certificate (public), for {@link SANDBOX_PROXY_CA_PATH}. */
  caPem: string
  addRules: (rules: RunVaultRule[]) => Promise<void>
  /** Delete the vault and its proxy token, which stops at once. Never throws. */
  close: () => Promise<void>
}

const ownerTokens = new Map<string, Promise<string>>()

/** What an Agent Vault request answered: the status and the parsed JSON body. */
type AvResponse = { ok: boolean; status: number; body: Record<string, unknown> }

/**
 * A fetch whose timeout covers the whole exchange: the body is read here,
 * under the timer, so a body that stops cannot hang the caller and no timer
 * outlives the request. The SDK clears its own timer at the headers, so it
 * uses this fetch too.
 */
async function boundedFetch(
  input: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> {
  const abort = new AbortController()
  const timer = setTimeout(
    () => abort.abort(new Error(`No answer in ${REQUEST_TIMEOUT_MS} ms`)),
    REQUEST_TIMEOUT_MS,
  )
  try {
    const response = await fetch(input, {
      ...init,
      signal: init.signal
        ? AbortSignal.any([init.signal, abort.signal])
        : abort.signal,
    })
    const body = await response.arrayBuffer()
    return new Response(body.byteLength === 0 ? null : body, response)
  } finally {
    clearTimeout(timer)
  }
}

/** One request to the Agent Vault API, with its JSON body parsed. */
async function avFetch(
  access: AgentVaultAccess,
  path: string,
  init: { method?: string; token?: string; body?: unknown } = {},
): Promise<AvResponse> {
  try {
    const response = await boundedFetch(`${access.address}${path}`, {
      method: init.method ?? "GET",
      headers: {
        "content-type": "application/json",
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
    const text = await response.text()
    let body: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed && typeof parsed === "object") body = parsed as typeof body
    } catch {
      // A body that is not JSON (an error page) has no fields.
    }
    return { ok: response.ok, status: response.status, body }
  } catch (error) {
    throw new AgentVaultUnavailableError(
      `Agent Vault is not reachable at ${access.address}`,
      { cause: error },
    )
  }
}

async function login(access: AgentVaultAccess): Promise<string> {
  const password = await access.ownerPassword()
  const credentials = { email: OWNER_EMAIL, password }
  const tryLogin = async () => {
    const response = await avFetch(access, "/v1/auth/login", {
      method: "POST",
      body: credentials,
    })
    const token =
      response.ok && typeof response.body.token === "string"
        ? response.body.token
        : undefined
    return { response, token }
  }
  const first = await tryLogin()
  if (first.token) return first.token
  // A new instance answers each login with 503 `not_initialized` until an
  // owner registers.
  const empty = first.response.body.error === "not_initialized"
  // Register only while the instance has no owner (the first account becomes
  // the owner). An instance with an owner that refuses this password stays
  // closed: the password changed, or another backend owns it.
  const status = await avFetch(access, "/v1/status")
  const initialized = status.ok ? status.body.needs_first_user === false : true
  if (initialized && !empty)
    throw new AgentVaultUnavailableError(
      `Agent Vault refused the backend's owner password (${first.response.status}); see "Agent Vault owner password" in the self-hosting docs`,
    )
  const registered = initialized
    ? undefined
    : await avFetch(access, "/v1/auth/register", {
        method: "POST",
        body: credentials,
      })
  if (registered?.ok && typeof registered.body.token === "string")
    return registered.body.token
  // Another process (the worker or another backend task) registered the owner
  // after this process's first login, or before its own register.
  const again = await tryLogin()
  if (again.token) return again.token
  throw new AgentVaultUnavailableError(
    `Agent Vault refused the backend's owner account (${first.response.status}, ${registered?.status ?? "registered"}, ${again.response.status})`,
  )
}

/**
 * The cached owner login, or a new one. `stale` is a login that the instance
 * no longer takes: a new login replaces it once, and each caller that held
 * it shares that new login, so a replaced instance gets one register.
 */
function ownerToken(
  access: AgentVaultAccess,
  stale?: Promise<string>,
): Promise<string> {
  const cached = ownerTokens.get(access.address)
  if (cached && cached !== stale) return cached
  const next = login(access)
  ownerTokens.set(access.address, next)
  next.catch(() => ownerTokens.delete(access.address))
  return next
}

/**
 * The instance does not take the cached login: the session ended (401), or
 * the instance is a new one with no owner yet (503 `not_initialized`). Agent
 * Vault keeps no data across a restart, so a replaced task answers the old
 * token with 503 until the backend registers the owner again.
 */
function needsLogin(error: unknown): boolean {
  const { status, code } = error as { status?: number; code?: string }
  return status === 401 || (status === 503 && code === "not_initialized")
}

/** Run `fn` with an owner client; logs in again once when the instance does not take the login. */
async function asOwner<T>(
  access: AgentVaultAccess,
  fn: (client: AgentVault, token: string) => Promise<T>,
): Promise<T> {
  const attempt = async (session: Promise<string>) => {
    const token = await session
    return fn(
      new AgentVault({
        token,
        address: access.address,
        // The SDK calls only the function; it never preconnects.
        fetch: boundedFetch as typeof fetch,
        timeout: REQUEST_TIMEOUT_MS,
      }),
      token,
    )
  }
  const session = ownerToken(access)
  try {
    return await attempt(session)
  } catch (error) {
    if (!needsLogin(error)) throw unavailable(error)
    try {
      return await attempt(ownerToken(access, session))
    } catch (retried) {
      throw unavailable(retried)
    }
  }
}

function unavailable(error: unknown): Error {
  if (error instanceof AgentVaultUnavailableError) return error
  const status = (error as { status?: number }).status
  if (status === undefined)
    return new AgentVaultUnavailableError("Agent Vault is not reachable", {
      cause: error,
    })
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * The address a sandbox dials: an IP, because sandboxes resolve no names.
 * Agent Vault on this machine (host dev, CI) is the sandbox's Docker host,
 * which every Docker sandbox has in its hosts file.
 */
async function proxyHost(access: AgentVaultAccess): Promise<string> {
  if (access.proxyHost) return access.proxyHost
  const host = new URL(access.address).hostname.replace(/^\[(.*)\]$/, "$1")
  if (host === "localhost" || host.startsWith("127.") || host === "::1")
    return "host.docker.internal"
  if (isIP(host)) return host.includes(":") ? `[${host}]` : host
  try {
    return (await lookup(host, { family: 4 })).address
  } catch (error) {
    throw new AgentVaultUnavailableError(
      `Agent Vault is not reachable at ${access.address}`,
      { cause: error },
    )
  }
}

function credentialKey(rule: string, part: string): string {
  return `${rule.replace(/[^a-z0-9]/gi, "_").toUpperCase()}_${part}`
}

/**
 * Each rule as an Agent Vault service that sets the whole `Authorization`
 * header (a path rule matches that exact path). Agent Vault sets the `Host`
 * header from the target it dials, so a rule cannot send its header to
 * another site. A rule with no credential is a passthrough service: the
 * proxy allows its exact host and path and adds no header.
 */
function servicesFor(rules: RunVaultRule[]): {
  credentials: Record<string, string>
  services: ServiceInput[]
} {
  const credentials: Record<string, string> = {}
  const services: ServiceInput[] = rules.map((rule) => {
    const host = `${rule.host}${rule.path ?? ""}`
    if (rule.authorization === null)
      return { name: rule.name, host, auth: { type: "passthrough" } }
    const key = credentialKey(rule.name, "AUTHORIZATION")
    credentials[key] = rule.authorization
    return {
      name: rule.name,
      host,
      auth: { type: "custom", headers: { Authorization: `{{ ${key} }}` } },
    }
  })
  return { credentials, services }
}

/** The names of the rules that the backend makes for its own callbacks. */
const CALLBACK_RULE =
  /^(model-proxy-(chat|models)|tool-bridge|sandbox-channel)$/

/** A rule that the run vault of a hosted sandbox (AgentCore, nitro) must not hold. */
export class RunVaultRuleRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RunVaultRuleRefusedError"
  }
}

/**
 * The run's vault is gone: ECS replaced the Agent Vault task, and a new
 * instance keeps no data. The run's sandbox holds a proxy session and trusts
 * a CA of the old instance, so it cannot work again in place. The owner of
 * the sandbox destroys it, and a new sandbox gets a new vault, session and
 * CA.
 */
export class RunVaultLostError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      "Agent Vault restarted and lost the credentials of this sandbox. Run it again: a new sandbox gets new credentials.",
      options,
    )
    this.name = "RunVaultLostError"
  }
}

/** Agent Vault's answer for a vault that it does not have: 404 `Vault "<name>" not found`. */
function isLostVault(error: unknown): boolean {
  const { status, code } = error as { status?: number; code?: string }
  return status === 404 && /^Vault\b.*\bnot found$/.test(code ?? "")
}

/**
 * The rules as the run vault of a hosted sandbox (AgentCore or nitro) may
 * hold them (CTX-1287). Other deployments get `rules` as they are.
 *
 * On AWS, Agent Vault's network allowlist (`AGENT_VAULT_NETWORK_ALLOWLIST`)
 * holds the backend's own subnets, so that a sandbox can call back the
 * backend task that runs its turn: the model proxy on `PORT` and the tool
 * bridge on a port that the kernel selects. The allowlist is one list for
 * the whole Agent Vault, so it applies to each rule. A host that a customer
 * names (a plain git source) can resolve to a backend task. Agent Vault
 * resolves the host again when it connects, so a check of the addresses
 * here cannot hold: the DNS answer can change after it (DNS rebinding).
 *
 * The control that holds when Agent Vault connects is the port. Agent Vault
 * forwards a request only when a rule matches its host and its port (a rule
 * with a port matches only that port), and it connects to the port of the
 * request. DNS can change the address, but not the port. Thus each rule
 * except a callback rule gets port 443: a rule with no port gets `:443`,
 * and a rule with another port (`PORT`, the tool bridge ports, or 80 for
 * plain HTTP) is refused. The backend does not listen on 443, and the
 * allowlist must hold no other service that does. A callback rule is a
 * model proxy or tool bridge rule (by its name) whose host is the backend's
 * own callback name; a rule needs both.
 *
 * As a first layer only, a rule host that resolves to an address that is
 * not public now is refused. A failed lookup fails closed as
 * {@link AgentVaultUnavailableError}. The vault must also refuse each
 * request that no rule matches ({@link openRunVault}).
 *
 * On self-host, a customer runs ctxpipe in its own network, and a plain git
 * source can have a private host and another port, as with Docker. So there
 * only the callback rules have a check: their host must be the backend's own
 * callback name.
 */
async function hostedRules(
  access: AgentVaultAccess,
  rules: RunVaultRule[],
): Promise<RunVaultRule[]> {
  const hosted = access.hosted
  if (!hosted) return rules
  return Promise.all(
    rules.map(async (rule) => {
      const [, hostname, port] = /^([^:]+)(?::(\d+))?$/.exec(rule.host) ?? []
      if (!hostname)
        throw new RunVaultRuleRefusedError(
          `The host of the vault rule ${rule.name} is not "<name>" or "<name>:<port>"`,
        )
      if (CALLBACK_RULE.test(rule.name) && hosted.isCallbackHost(hostname))
        return rule
      if (hosted.selfHost) {
        if (CALLBACK_RULE.test(rule.name))
          throw new RunVaultRuleRefusedError(
            `The host of the vault rule ${rule.name} is not the backend's own callback name`,
          )
        return rule
      }
      if (port !== undefined && Number(port) !== 443)
        throw new RunVaultRuleRefusedError(
          `The vault rule ${rule.name} names port ${port}: on a hosted sandbox, only the backend's callback rules can use a port other than 443`,
        )
      const addresses = await hosted.lookup(hostname).catch((error) => {
        throw new AgentVaultUnavailableError(
          `The host ${hostname} of the vault rule ${rule.name} does not resolve`,
          { cause: error },
        )
      })
      if (!addresses.length || !addresses.every(isPublicAddress))
        throw new RunVaultRuleRefusedError(
          `The host ${hostname} of the vault rule ${rule.name} has no public address`,
        )
      return { ...rule, host: `${hostname}:443` }
    }),
  )
}

/** The vault name of a run: stable, so a retry and the sweep find it. */
export function runVaultName(runKey: string): string {
  return `${RUN_VAULT_PREFIX}${createHash("sha256").update(runKey).digest("hex").slice(0, 40)}`
}

/**
 * Add `rules` to the run's vault, or replace the rules with the same names
 * (Agent Vault keys a service by its name). With `replace`, the vault keeps
 * no other rule. The `sandbox-channel` rule of a nitro task is in a channel
 * vault of its own, and never in the session vault that `replace` writes.
 * A later step of the same run calls this from any process: the session of
 * the sandbox stays the same. Throws {@link RunVaultLostError} when Agent
 * Vault no longer has the vault.
 */
export async function setRunVaultRules(
  access: AgentVaultAccess,
  runKey: string,
  rules: RunVaultRule[],
  options: { replace?: boolean } = {},
): Promise<void> {
  await writeRunVaultRules(
    access,
    runKey,
    await hostedRules(access, rules),
    options,
  )
}

/** {@link setRunVaultRules} with rules that {@link hostedRules} gave. */
async function writeRunVaultRules(
  access: AgentVaultAccess,
  runKey: string,
  rules: RunVaultRule[],
  options: { replace?: boolean } = {},
): Promise<void> {
  if (rules.length === 0 && !options.replace) return
  const { credentials, services } = servicesFor(rules)
  try {
    await asOwner(access, async (client) => {
      const vault = client.vault(runVaultName(runKey))
      // Agent Vault refuses an empty credentials map.
      if (Object.keys(credentials).length > 0)
        await vault.credentials?.set(credentials)
      if (options.replace) await vault.services?.replaceAll(services)
      else await vault.services?.set(services)
    })
  } catch (error) {
    if (isLostVault(error)) throw new RunVaultLostError({ cause: error })
    throw error
  }
}

/**
 * The proxy token of a run vault: the token of an agent with the vault's
 * name, whose only grant is that vault. Agent Vault counts its proxy limits
 * for each agent and vault, so each run has its own share. The token has no
 * expiry: {@link deleteRunVault} ends it.
 */
async function createProxyToken(
  access: AgentVaultAccess,
  name: string,
): Promise<string> {
  return asOwner(access, async (_client, token) => {
    // A retry of the same run gets a new agent on its vault.
    await deleteAgent(access, token, name)
    const response = await avFetch(access, "/v1/agents", {
      method: "POST",
      token,
      body: { name, vaults: [{ vault_name: name, vault_role: "proxy" }] },
    })
    const created = response.body.av_agent_token
    if (!response.ok || typeof created !== "string")
      throw requestFailed("Creating the proxy token failed", response)
    return created
  })
}

async function deleteAgent(
  access: AgentVaultAccess,
  token: string,
  name: string,
): Promise<void> {
  const response = await avFetch(
    access,
    `/v1/agents/${encodeURIComponent(name)}/delete`,
    { method: "POST", token, body: {} },
  )
  if (!response.ok && response.status !== 404)
    throw requestFailed("Deleting a proxy token failed", response)
}

/** An error with the status and the code that {@link needsLogin} reads. */
function requestFailed(message: string, response: AvResponse): Error {
  return Object.assign(new Error(`${message} (${response.status})`), {
    status: response.status,
    code: response.body.error,
  })
}

/** The TLS proxy of the instance: its URL for the sandboxes, and its CA. */
async function proxyInfo(
  access: AgentVaultAccess,
): Promise<{ url: URL; caPem: string }> {
  const response = await boundedFetch(`${access.address}/v1/mitm/ca.pem`)
  const port = response.headers.get("X-MITM-Port")
  if (!response.ok || !port)
    throw new AgentVaultUnavailableError(
      "Agent Vault has no TLS proxy (MITM is off)",
    )
  const scheme = response.headers.get("X-MITM-TLS") === "1" ? "https" : "http"
  return {
    url: new URL(`${scheme}://${await proxyHost(access)}:${port}`),
    caPem: await response.text(),
  }
}

/**
 * Create the run's vault with `rules` and a proxy token for the sandbox.
 * Throws {@link AgentVaultUnavailableError} when Agent Vault does not answer.
 *
 * `unmatchedHosts` is what the proxy does with a request that no rule
 * matches: `passthrough` (the default) forwards it with no credential, and
 * `deny` refuses it with a 403. A rule with a path matches that exact path
 * only, so `deny` also refuses the other paths of a rule's host. On a hosted
 * sandbox, a vault must use `deny` (see {@link hostedRules}), and a
 * rule that it refuses stops the open before a vault exists. With nitro on
 * self-host, a caller can ask for `passthrough`, but it must say so.
 */
export async function openRunVault(input: {
  access: AgentVaultAccess
  runKey: string
  rules: RunVaultRule[]
  unmatchedHosts?: "passthrough" | "deny"
}): Promise<RunVault> {
  const { access } = input
  if (
    access.hosted &&
    input.unmatchedHosts !== "deny" &&
    !(access.hosted.selfHost && input.unmatchedHosts === "passthrough")
  )
    throw new RunVaultRuleRefusedError(
      "On a hosted sandbox, a run vault must refuse each host that no rule names",
    )
  const checked = await hostedRules(access, input.rules)
  const name = runVaultName(input.runKey)
  const proxy = await proxyInfo(access).catch((error: unknown) => {
    throw unavailable(error)
  })
  const addRules = (rules: RunVaultRule[]) =>
    setRunVaultRules(access, input.runKey, rules)
  const close = async () => {
    await deleteRunVault(access, name).catch((error: unknown) =>
      log.warn({
        step: "agent-vault-run-close",
        message: `Deleting a run vault failed; the sweep deletes it: ${String(error)}`,
      }),
    )
  }
  await asOwner(access, async (client) => {
    try {
      await client.createVault({ name })
    } catch (error) {
      // A retry of the same run reuses its vault.
      if ((error as { status?: number }).status !== 409) throw error
    }
  })
  try {
    // The policy and the rules are in place before the token exists.
    if (input.unmatchedHosts)
      await setUnmatchedHostPolicy(access, name, input.unmatchedHosts)
    await writeRunVaultRules(access, input.runKey, checked)
    proxy.url.username = encodeURIComponent(
      await createProxyToken(access, name),
    )
    proxy.url.password = encodeURIComponent(name)
    const proxyUrl = proxy.url.href.replace(/\/$/, "")
    const proxied = buildProxyEnv(
      {
        env: {
          HTTPS_PROXY: proxyUrl,
          HTTP_PROXY: proxyUrl,
          NO_PROXY: "localhost,127.0.0.1",
        },
        caCertificate: proxy.caPem,
      },
      SANDBOX_PROXY_CA_PATH,
    )
    return {
      name,
      caPem: proxy.caPem,
      addRules,
      close,
      env: {
        ...proxied,
        // curl reads only the lowercase name for `http://` targets.
        http_proxy: proxied.HTTP_PROXY ?? "",
        https_proxy: proxied.HTTPS_PROXY ?? "",
        no_proxy: proxied.NO_PROXY ?? "",
        // Git sends the token in its first CONNECT. Its default
        // (`anyauth`) first sends a CONNECT with no credentials and gets a
        // 407. Agent Vault counts each 407 as a failure against the client
        // address, and refuses each CONNECT after 50 failures in 5 minutes
        // (HTTP 429). All the sandboxes of a host share one address (CTX-1470).
        GIT_HTTP_PROXY_AUTHMETHOD: "basic",
      },
    }
  } catch (error) {
    await close()
    throw unavailable(error)
  }
}

/**
 * Set what the vault's proxy does with a request that no rule matches, and
 * read the result back: an answer that does not confirm the policy fails
 * closed.
 */
async function setUnmatchedHostPolicy(
  access: AgentVaultAccess,
  name: string,
  policy: "passthrough" | "deny",
): Promise<void> {
  await asOwner(access, async (_client, token) => {
    const response = await avFetch(
      access,
      `/v1/vaults/${encodeURIComponent(name)}/settings`,
      { method: "PATCH", token, body: { unmatched_host_policy: policy } },
    )
    if (!response.ok || response.body.unmatched_host_policy !== policy)
      throw Object.assign(
        new AgentVaultUnavailableError(
          `Agent Vault did not set the unmatched host policy "${policy}" (${response.status})`,
        ),
        // A login that the instance does not take makes `asOwner` log in
        // again and retry (`needsLogin`).
        { status: response.status, code: response.body.error },
      )
  })
}

/**
 * Delete a run vault and its proxy token. The token goes first: when this
 * stops half way, the vault is still there, so the sweep finds it.
 */
export async function deleteRunVault(
  access: AgentVaultAccess,
  name: string,
): Promise<void> {
  await asOwner(access, async (client, token) => {
    await deleteAgent(access, token, name)
    try {
      await client.deleteVault(name)
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error
    }
  })
}

/**
 * Delete run vaults older than `minAgeMs` that a turn end did not delete.
 * Returns the count deleted. Never throws.
 */
export async function sweepRunVaults(
  access: AgentVaultAccess,
  minAgeMs: number,
): Promise<number> {
  try {
    const listed = await asOwner(access, async (_client, token) => {
      const response = await avFetch(access, "/v1/vaults", { token })
      if (!response.ok) throw requestFailed("Listing vaults failed", response)
      return response.body as {
        vaults?: Array<{ name: string; created_at: string }>
      }
    })
    let deleted = 0
    for (const vault of listed.vaults ?? []) {
      if (!vault.name.startsWith(RUN_VAULT_PREFIX)) continue
      if (Date.now() - Date.parse(vault.created_at) < minAgeMs) continue
      await deleteRunVault(access, vault.name)
      deleted += 1
    }
    return deleted
  } catch (error) {
    log.warn({
      step: "agent-vault-sweep",
      message: `Sweeping run vaults failed: ${String(error)}`,
    })
    return 0
  }
}

/** The shell command that writes the proxy CA into a sandbox. */
export function writeProxyCaCommand(caPem: string): string {
  return `mkdir -p "$(dirname ${SANDBOX_PROXY_CA_PATH})" && printf '%s\\n' '${caPem.trim().replace(/'/g, "")}' > ${SANDBOX_PROXY_CA_PATH}`
}

/** Write the proxy CA into a sandbox (before anything there uses the proxy). */
export async function writeProxyCa(
  handle: Pick<SandboxHandle, "process">,
  caPem: string,
): Promise<void> {
  const written = await handle.process.exec(writeProxyCaCommand(caPem))
  if (written.exitCode !== 0)
    throw new Error(`Writing the proxy CA failed: ${written.stderr}`)
}
