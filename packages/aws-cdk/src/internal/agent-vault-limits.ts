/**
 * The rate limits of Agent Vault with Docker sandboxes: Compose
 * (`x-agent-vault-limits` in docker-compose.yml, kept equal by a backend test)
 * and the backend's contract tests. The stack of this package has
 * {@link AGENT_VAULT_NITRO_LIMIT_ENV}.
 *
 * - `PROXY`: counted for each vault, because each proxy token names an agent.
 *   All sandboxes of a turn share one vault, and a package install makes many
 *   requests at once, so the proxy tier is raised.
 * - `AUTH`: the pre-auth gate is off (CTO decision, CTX-1472). With the
 *   stock gate, 50 proxy-auth failures in 5 minutes from one peer address
 *   refuse each CONNECT from that address with 429. Many sandboxes share one
 *   address behind a load balancer, so one sandbox could lock out the
 *   sandboxes of every organization. `MAX` is the largest value that Agent
 *   Vault parses (a Go `int`). The 1-second window keeps the failure history
 *   of a key small: the global tier (2,000 requests per second) limits it.
 *   The same tier limits the anonymous API endpoints (login, registration,
 *   password reset). On AWS, only the backend and the worker reach the API.
 *   In host dev, local containers reach it too. Each owner password is
 *   random.
 * - `LOCK`: an instance setting (UI or API) cannot change these values. A
 *   setting overrides an environment value otherwise.
 */
export const AGENT_VAULT_RATE_LIMIT_ENV = {
  AGENT_VAULT_RATELIMIT_PROXY_RATE: "200",
  AGENT_VAULT_RATELIMIT_PROXY_BURST: "2000",
  AGENT_VAULT_RATELIMIT_PROXY_CONCURRENCY: "256",
  AGENT_VAULT_RATELIMIT_AUTH_MAX: "9223372036854775807",
  AGENT_VAULT_RATELIMIT_AUTH_WINDOW: "1s",
  AGENT_VAULT_RATELIMIT_LOCK: "true",
} as const

/**
 * The limits with Nitro sandboxes, as on hosted: one Agent Vault task serves
 * all sessions, so the share of one vault must leave room for the others. A
 * request over the 16 waits for up to 2 seconds. Measured on 2026-12-22: an npm
 * and a pnpm install of about 800 packages end as with 256 at once.
 */
export const AGENT_VAULT_NITRO_LIMIT_ENV = {
  ...AGENT_VAULT_RATE_LIMIT_ENV,
  AGENT_VAULT_RATELIMIT_PROXY_RATE: "100",
  AGENT_VAULT_RATELIMIT_PROXY_BURST: "1000",
  AGENT_VAULT_RATELIMIT_PROXY_CONCURRENCY: "16",
  // Agent Vault holds a request body without a length in memory. The largest
  // bodies of a run are its model calls and the batches of the command channel
  // (below 4 MiB).
  AGENT_VAULT_MAX_REQUEST_BYTES: "6291456",
} as const

/**
 * The most agent tasks that the backend runs at once (a backend test keeps it
 * equal to the limit there). The memory of Agent Vault must hold them all.
 */
export const AGENT_TASK_LIMIT = 10
