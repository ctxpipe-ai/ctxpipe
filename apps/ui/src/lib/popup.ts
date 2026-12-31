import type { QueryClient } from "@tanstack/react-query"
import { useEffect, useRef } from "react"

import {
  githubConnectorKeys,
  githubInstallationIsLinked,
} from "@/features/connectors/queries/github-connector"
import { orgConnectionsKeys } from "@/features/connectors/queries/org-connections"
import { client } from "@/lib/api"
import { ApiError, readApiJson } from "@/lib/api-result"
import { authConfigQuery } from "@/lib/useGetAuthConfig"

/**
 * Shared key for the GitHub setup popup to relay `installation_id` back to the
 * opener via localStorage. The popup writes, the opener reads + deletes.
 */
export const GITHUB_SETUP_RESULT_KEY = "github-setup-result"
const GITHUB_SETUP_ORG_HINT_KEY = "github-setup-org-hint"
export const NOTION_SETUP_RESULT_KEY = "notion-setup-result"
export const PAGERDUTY_SETUP_RESULT_KEY = "pagerduty-setup-result"
/** Draft `con_*` id for wizard: popup callback merges install with this row. */
export const GITHUB_DRAFT_CONNECTION_KEY = "github-draft-connection-id"
const GITHUB_POPUP_FLOW_KEY = "github-popup-flow"
const GITHUB_SETUP_RETURN_KEY = "github-setup-return"

const GITHUB_POPUP_FLOW_TTL_MS = 15 * 60 * 1000

type GithubPopupFlowState = {
  nonce: string
  startedAtMs: number
}

export type GithubSetupPopupResult = {
  status: GithubSetupRegistrationStatus
  /** With `registration_failed`: what the user can do, when the backend knows it. */
  message?: string
}

/** A Workspace whose access the user changes on GitHub, and its connection. */
export type GithubAccessTarget = {
  orgSlug: string
  workspaceSlug: string
  connectionId: string
  installationId: number | null
}

type GithubSetupRegistrationStatus =
  | "no_result"
  /** The connection of the `GithubAccessTarget` keeps its installation. */
  | "unchanged"
  | "registered"
  | "registration_failed"
  /** Left for GitHub to confirm access, or for `/.github/setup`; callers do nothing. */
  | "redirected"

type NotionSetupPopupResult =
  | { status: "no_result" }
  | { status: "connected"; connectionId: string }
  | { status: "error"; error: string }

type PagerdutySetupPopupResult =
  | { status: "no_result" }
  | { status: "connected"; connectionId: string }
  | { status: "error"; error: string }

/** Window name used when opening the GitHub app install popup. */
export const GITHUB_POPUP_NAME = "github-app-install"
export const NOTION_POPUP_NAME = "ctxpipe-notion-connect"
export const GITHUB_SETUP_RESULT_MESSAGE = "ctxpipe-github-setup-result"

function safeNowMs() {
  return Date.now()
}

function parsePopupFlowState(raw: string | null): GithubPopupFlowState | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<GithubPopupFlowState>
    if (
      typeof parsed.nonce !== "string" ||
      parsed.nonce.length === 0 ||
      typeof parsed.startedAtMs !== "number"
    ) {
      return null
    }
    if (safeNowMs() - parsed.startedAtMs > GITHUB_POPUP_FLOW_TTL_MS) return null
    return { nonce: parsed.nonce, startedAtMs: parsed.startedAtMs }
  } catch {
    return null
  }
}

function createPopupFlowNonce() {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID()
  }
  return `${safeNowMs()}-${Math.random().toString(36).slice(2)}`
}

export function beginGithubPopupFlow() {
  if (typeof window === "undefined") return null
  const state: GithubPopupFlowState = {
    nonce: createPopupFlowNonce(),
    startedAtMs: safeNowMs(),
  }
  localStorage.setItem(GITHUB_POPUP_FLOW_KEY, JSON.stringify(state))
  return state.nonce
}

export function getActiveGithubPopupFlowState() {
  if (typeof window === "undefined") return null
  const parsed = parsePopupFlowState(
    localStorage.getItem(GITHUB_POPUP_FLOW_KEY),
  )
  if (!parsed) localStorage.removeItem(GITHUB_POPUP_FLOW_KEY)
  return parsed
}

export function clearGithubPopupFlow() {
  if (typeof window === "undefined") return
  localStorage.removeItem(GITHUB_POPUP_FLOW_KEY)
}

/**
 * Persist the org context before opening the GitHub install flow so direct
 * callback navigation can resolve the intended org without guessing.
 */
export function setGithubSetupOrgHint(orgSlug: string) {
  if (typeof window === "undefined" || !orgSlug) return
  localStorage.setItem(GITHUB_SETUP_ORG_HINT_KEY, orgSlug)
}

/**
 * Consume the stored org hint once on callback handling. The hint is
 * intentionally short-lived to avoid stale org selection.
 */
export function consumeGithubSetupOrgHint() {
  if (typeof window === "undefined") return null
  const orgSlug = localStorage.getItem(GITHUB_SETUP_ORG_HINT_KEY)
  localStorage.removeItem(GITHUB_SETUP_ORG_HINT_KEY)
  return orgSlug
}

/**
 * The Workspace to go back to after a trip to GitHub in the page itself (the
 * browser blocked the popup). It is read once, and it ends with the time of a
 * popup flow.
 */
export function consumeGithubSetupReturn(): GithubAccessTarget | null {
  if (typeof window === "undefined") return null
  const raw = localStorage.getItem(GITHUB_SETUP_RETURN_KEY)
  localStorage.removeItem(GITHUB_SETUP_RETURN_KEY)
  if (!raw) return null
  try {
    const { startedAtMs, ...target } = JSON.parse(raw) as GithubAccessTarget & {
      startedAtMs: number
    }
    return safeNowMs() - startedAtMs > GITHUB_POPUP_FLOW_TTL_MS ? null : target
  } catch {
    return null
  }
}

/**
 * The GitHub authorize address of a `github_authorization_required` refusal,
 * or `null`. The page goes there only when it is the deployment's GitHub
 * authorize page: `authorizePage` from `/.auth/api/config`, GitHub's own
 * when the deployment has no OAuth forwarder.
 */
export function githubAuthorizeUrlOf(
  error: unknown,
  authorizePage = "https://github.com/login/oauth/authorize",
): string | null {
  if (
    !(error instanceof ApiError) ||
    error.body.why !== "github_authorization_required" ||
    typeof error.body.authorizeUrl !== "string"
  )
    return null
  try {
    const url = new URL(error.body.authorizeUrl)
    const page = new URL(authorizePage)
    return url.protocol === "https:" &&
      url.origin === page.origin &&
      url.pathname === page.pathname
      ? url.toString()
      : null
  } catch {
    return null
  }
}

/**
 * GitHub preserves `state` when it redirects to a GitHub App setup URL. Use
 * the popup nonce so the callback can identify this flow even when the
 * cross-origin navigation strips `window.opener` and `window.name`.
 */
export function withGithubPopupState(url: string, nonce: string | null) {
  if (!nonce) return url
  const installUrl = new URL(url)
  installUrl.searchParams.set("state", nonce)
  return installUrl.toString()
}

type PopupOptions = {
  name?: string
  width?: number
  height?: number
}

export function openCenteredPopup(url: string, options?: PopupOptions) {
  if (typeof window === "undefined") return null

  const width = options?.width ?? 1100
  const height = options?.height ?? 760
  const left = Math.max(0, window.screenX + (window.outerWidth - width) / 2)
  const top = Math.max(0, window.screenY + (window.outerHeight - height) / 2)

  const popup = window.open(
    url,
    options?.name ?? "github-connect",
    [
      "popup=yes",
      `width=${Math.floor(width)}`,
      `height=${Math.floor(height)}`,
      `left=${Math.floor(left)}`,
      `top=${Math.floor(top)}`,
      "resizable=yes",
      "scrollbars=yes",
    ].join(","),
  )

  if (!popup) {
    window.location.assign(url)
    return null
  }

  popup.focus()
  return popup
}

/**
 * Open the install page of a GitHub App in the popup, with the state that
 * brings the popup back to this page. Returns null when the browser blocks
 * the popup: this page then goes to GitHub itself, and `/.github/setup` brings
 * the user back to the Workspace of `target`.
 */
export function openGithubInstallPopup(
  orgSlug: string,
  url: string,
  target?: GithubAccessTarget,
) {
  try {
    localStorage.removeItem(GITHUB_DRAFT_CONNECTION_KEY)
    localStorage.removeItem(GITHUB_SETUP_RESULT_KEY)
    localStorage.removeItem(GITHUB_SETUP_RETURN_KEY)
    // Before the open: a blocked popup unloads this page.
    if (target)
      localStorage.setItem(
        GITHUB_SETUP_RETURN_KEY,
        JSON.stringify({ ...target, startedAtMs: safeNowMs() }),
      )
  } catch {
    // ignore
  }
  setGithubSetupOrgHint(orgSlug)
  const popup = openCenteredPopup(
    withGithubPopupState(url, beginGithubPopupFlow()),
    { name: GITHUB_POPUP_NAME, width: 1120, height: 780 },
  )
  if (popup) localStorage.removeItem(GITHUB_SETUP_RETURN_KEY)
  else clearGithubPopupFlow()
  return popup
}

/**
 * Polls until `popup` is closed or an optional result key is written, then runs
 * `onClosed`. Returns a disposer that clears the watcher.
 * Prefer {@link useWatchPopupClose} in components so cleanup runs on unmount and when opening a new popup.
 */
function onPopupClosed(
  popup: Window,
  onClosed: () => void,
  options?: { resultKey?: string; messageType?: string },
) {
  if (typeof window === "undefined") return () => {}

  let settled = false
  const settle = () => {
    if (settled) return
    settled = true
    window.clearInterval(timer)
    if (options?.resultKey) {
      window.removeEventListener("storage", onStorage)
      window.removeEventListener("message", onMessage)
    }
    onClosed()
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === options?.resultKey && event.newValue) settle()
  }
  const onMessage = (event: MessageEvent) => {
    if (!options?.resultKey || !options.messageType) return
    if (event.source !== popup || event.data?.type !== options.messageType) {
      return
    }
    const result = event.data.result
    if (!result || typeof result.installationId !== "number") return
    localStorage.setItem(options.resultKey, JSON.stringify(result))
    settle()
  }
  const timer = window.setInterval(() => {
    if (options?.resultKey && localStorage.getItem(options.resultKey)) {
      settle()
      return
    }
    if (popup.closed) settle()
  }, 400)

  if (options?.resultKey) {
    window.addEventListener("storage", onStorage)
    if (options.messageType) window.addEventListener("message", onMessage)
  }

  return () => {
    settled = true
    window.clearInterval(timer)
    if (options?.resultKey) {
      window.removeEventListener("storage", onStorage)
      window.removeEventListener("message", onMessage)
    }
  }
}

/** Registers a popup close watcher; clears any prior watcher on unmount or on the next register call. */
export function useWatchPopupClose() {
  const cleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      cleanupRef.current?.()
      cleanupRef.current = null
    }
  }, [])

  return (
    popup: Window,
    onClosed: () => void,
    options?: { resultKey?: string; messageType?: string },
  ) => {
    cleanupRef.current?.()
    cleanupRef.current = onPopupClosed(popup, onClosed, options)
  }
}

/** The installation that the popup returned, or null without a result. */
function returnedInstallationId(raw: string | null): number | null {
  try {
    const parsed = JSON.parse(raw ?? "null") as {
      installationId?: number
    } | null
    return parsed?.installationId ?? null
  } catch {
    return null
  }
}

/**
 * Reads the GitHub setup result from localStorage (written by the popup),
 * POSTs the installation registration, and invalidates the relevant query.
 *
 * With `target`, the user changed the access of a connection that exists. Its
 * installation stays the same, and nothing registers, except after a new
 * install of the App: the connection then takes the new installation.
 */
export async function handleGithubSetupPopupResult(
  orgSlug: string,
  queryClient: QueryClient,
  target?: GithubAccessTarget,
): Promise<GithubSetupPopupResult> {
  const raw = localStorage.getItem(GITHUB_SETUP_RESULT_KEY)
  localStorage.removeItem(GITHUB_SETUP_RESULT_KEY)
  const activePopupFlow = getActiveGithubPopupFlowState()
  if (target) {
    const returned = returnedInstallationId(raw)
    if (returned === null || returned === target.installationId) {
      clearGithubPopupFlow()
      return { status: "unchanged" }
    }
  }

  let status: GithubSetupRegistrationStatus = "no_result"
  let message: string | undefined

  if (raw) {
    try {
      const parsed = JSON.parse(raw) as {
        installationId: number
        connectionId?: string
        popupFlowNonce?: string
      }
      const { installationId, popupFlowNonce } = parsed
      const connectionId = target?.connectionId ?? parsed.connectionId
      const nonceMatches =
        !activePopupFlow ||
        (typeof popupFlowNonce === "string" &&
          popupFlowNonce.length > 0 &&
          popupFlowNonce === activePopupFlow.nonce)
      if (githubInstallationIsLinked({ installationId }) && orgSlug) {
        if (nonceMatches) {
          const response = await client[
            ":orgSlug"
          ].api.v1.github.installation.$post({
            param: { orgSlug },
            json: {
              installationId,
              ...(connectionId ? { connectionId } : {}),
              ...(target ? { workspaceSlug: target.workspaceSlug } : {}),
            },
          })
          try {
            await readApiJson(response)
            status = "registered"
          } catch (e) {
            const authorizeUrl = githubAuthorizeUrlOf(
              e,
              (await queryClient.ensureQueryData(authConfigQuery))
                .githubAuthorizeUrl,
            )
            if (
              !authorizeUrl &&
              !(
                e instanceof ApiError &&
                e.body.why === "github_authorization_unavailable"
              )
            )
              throw e
            // The user authorizes the GitHub App once, and the backend
            // callback attaches the installation. Without a GitHub App client,
            // /.github/setup shows the way through the organization's own App.
            status = "redirected"
            // End the flow first. The navigation unloads this page before the
            // clear below runs, and a live flow makes /.github/setup act as
            // the popup and close itself.
            clearGithubPopupFlow()
            window.location.assign(
              authorizeUrl ??
                `/.github/setup?${new URLSearchParams({
                  installation_id: String(installationId),
                  orgSlug,
                  ...(connectionId ? { connectionId } : {}),
                })}`,
            )
          }
        }
      }
    } catch (e) {
      // Registration may fail — query invalidation below will reflect
      // current server state.
      status = "registration_failed"
      if (e instanceof ApiError && e.status === 409) message = e.message
    }
  }

  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: githubConnectorKeys.allInstallationForOrg(orgSlug),
      refetchType: "active",
    }),
    queryClient.invalidateQueries({
      queryKey: ["github-installation-setup", orgSlug],
      refetchType: "active",
    }),
    queryClient.invalidateQueries({
      queryKey: ["repositories", orgSlug],
      refetchType: "active",
    }),
    queryClient.invalidateQueries({
      queryKey: ["github-installation-repos-preview", orgSlug],
      refetchType: "active",
    }),
    queryClient.invalidateQueries({
      queryKey: githubConnectorKeys.bootstrap(orgSlug),
      refetchType: "active",
    }),
    queryClient.invalidateQueries({
      queryKey: ["github-connector-status", orgSlug],
      refetchType: "active",
    }),
    queryClient.invalidateQueries({
      queryKey: orgConnectionsKeys.list(orgSlug),
      refetchType: "active",
    }),
  ])

  if (status === "no_result") {
    try {
      const response = await client[":orgSlug"].api.v1.github.installation.$get(
        {
          param: { orgSlug },
          query: {},
        },
      )
      const linked = await readApiJson(response)
      if (githubInstallationIsLinked(linked)) status = "registered"
    } catch {
      // Keep "no_result" and let caller decide UX.
    }
  }

  clearGithubPopupFlow()

  return { status, message }
}

export function consumeNotionSetupPopupResult(): NotionSetupPopupResult {
  const raw = localStorage.getItem(NOTION_SETUP_RESULT_KEY)
  localStorage.removeItem(NOTION_SETUP_RESULT_KEY)
  if (!raw) return { status: "no_result" }

  try {
    const parsed = JSON.parse(raw) as {
      connectionId?: unknown
      error?: unknown
    }
    if (typeof parsed.connectionId === "string" && parsed.connectionId) {
      return { status: "connected", connectionId: parsed.connectionId }
    }
    if (typeof parsed.error === "string" && parsed.error) {
      return { status: "error", error: parsed.error }
    }
  } catch {
    return { status: "error", error: "Failed to read Notion setup result" }
  }

  return { status: "no_result" }
}

export function consumePagerdutySetupPopupResult(): PagerdutySetupPopupResult {
  const raw = localStorage.getItem(PAGERDUTY_SETUP_RESULT_KEY)
  localStorage.removeItem(PAGERDUTY_SETUP_RESULT_KEY)
  if (!raw) return { status: "no_result" }

  try {
    const parsed = JSON.parse(raw) as {
      connectionId?: unknown
      error?: unknown
      type?: unknown
    }
    if (
      parsed.type === "pagerduty-oauth-error" &&
      typeof parsed.error === "string"
    ) {
      return { status: "error", error: parsed.error }
    }
    if (typeof parsed.connectionId === "string" && parsed.connectionId) {
      return { status: "connected", connectionId: parsed.connectionId }
    }
    if (typeof parsed.error === "string" && parsed.error) {
      return { status: "error", error: parsed.error }
    }
  } catch {
    return { status: "error", error: "Failed to read PagerDuty setup result" }
  }

  return { status: "no_result" }
}
