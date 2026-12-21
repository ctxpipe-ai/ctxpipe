/**
 * The contract between the broker of the agent sandboxes and the session
 * agent in a pool task (ADR-082, decisions 2, 5 and 6). They meet only at
 * the two presigned URLs in the env of the task and at the config object:
 *
 * - `AGENT_CONFIG_URL`: a presigned GET of the config object. Before the
 *   claim the object does not exist, and the agent gets 404. The agent
 *   polls it once a second, and it exits with `configMissing` at the expiry
 *   of the URL (`X-Amz-Date` + `X-Amz-Expires`) when no claim came.
 * - `AGENT_START_MARKER_URL`: a presigned PUT of the start marker, with
 *   `if-none-match` signed into it. The agent puts the marker with
 *   `If-None-Match: *` when it has read the config. A 412 means that
 *   another party put it first: the agent exits with `startMarkerTaken`.
 *
 * The config object holds no repository or organization name. Its schema is
 * strict: an extra key fails the parse.
 */
import { z } from "zod"

/** The name of the one container of the agent task definition. */
export const AGENT_SANDBOX_CONTAINER_NAME = "agent"

/**
 * The tag of each agent task on hosted, set at its `RunTask`. The index runs
 * share the cluster, and ECS takes no condition on the family of a task at
 * `DescribeTasks` and `StopTask`, only its tags. So the role of the broker
 * may start a task only with this tag, and may read and stop only tagged
 * tasks; codesearch may read and stop none (factory `machines/hosted`,
 * `agent-sandbox.ts`).
 */
export const AGENT_SANDBOX_TASK_TAG = {
  key: "ctxpipe:sandbox",
  value: "agent",
} as const

/** The env names of the two presigned URLs: the only overrides of a task. */
export const AGENT_CONFIG_URL_ENV = "AGENT_CONFIG_URL"
export const AGENT_START_MARKER_URL_ENV = "AGENT_START_MARKER_URL"

/**
 * The exit codes of the session agent. `ok`: the channel closed, or the
 * session reached its deadline. `startMarkerTaken`: the start marker was
 * already there (HTTP 412), so another party read the config first.
 * `configMissing`: no claim came before the expiry of the config URL, or the
 * config failed the parse.
 */
export const AGENT_EXIT_CODE = {
  ok: 0,
  startMarkerTaken: 3,
  configMissing: 4,
} as const

/**
 * A claimed task exits by itself this long after its claim: the second
 * guard after the lifecycle sweep (ADR-082, decision 1).
 */
export const AGENT_SESSION_MAX_MS = 8 * 3600_000

/** The largest config object that the agent reads. */
export const AGENT_CONFIG_MAX_BYTES = 16 * 1024

/**
 * A URL with one of `protocols`, no query and no fragment. With
 * `credentials`, it must hold a user name (the session credential of the
 * proxy); without, it must hold no user name and no password.
 */
function plainUrl(options: { credentials: boolean; protocols: string[] }) {
  return z.url().refine(
    (value) => {
      const url = new URL(value)
      return (
        options.protocols.includes(url.protocol) &&
        url.search === "" &&
        url.hash === "" &&
        (options.credentials
          ? url.username !== ""
          : url.username === "" && url.password === "")
      )
    },
    `Not a plain ${options.protocols.join(" or ")} URL`,
  )
}

export const agentConfigSchema = z.strictObject({
  version: z.literal(1),
  /** The proxy of the run vault, with the session credential in it. */
  proxyUrl: plainUrl({ credentials: true, protocols: ["http:", "https:"] }),
  /** The CA of the proxy (public). */
  proxyCaPem: z
    .string()
    .max(8 * 1024)
    .startsWith("-----BEGIN CERTIFICATE-----"),
  /**
   * The channel route, which the agent reaches through the proxy: plain
   * HTTP on the callback port of the backend.
   */
  channelUrl: plainUrl({ credentials: false, protocols: ["http:"] }),
})

export type AgentConfig = z.infer<typeof agentConfigSchema>
