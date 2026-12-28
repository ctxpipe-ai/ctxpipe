/**
 * Forge `manifest.yml` for the ctxpipe app of a product. The worker only writes
 * this file (plus a minimal `package.json`); it does not copy `apps/forge-ctxpipe-agent`.
 * `remotes.baseUrl` is a **literal** public API origin (no `environment` placeholder).
 *
 * **Keep in sync** with the reference manifests in `apps/forge-ctxpipe-agent`
 * (`manifest.yml` for Confluence, `jira/manifest.yml` for Jira; used for
 * `forge lint` / operator deploys) on modules, scopes, and remote keys—reference may
 * still use `${REMOTE_BASE_URL}` for local/CI. If you add scopes or remotes, update both.
 */
import { stringify } from "yaml"

/** Each Atlassian product has its own Forge app, with its own scopes. */
export type ForgeProduct = "confluence" | "jira"

/** The product name for `forge install -p`, and for messages. */
export const FORGE_PRODUCT_NAMES: Record<ForgeProduct, string> = {
  confluence: "Confluence",
  jira: "Jira",
}

const PRODUCT_EVENTS: Record<ForgeProduct, string[]> = {
  confluence: [
    "avi:confluence:created:page",
    "avi:confluence:updated:page",
    "avi:confluence:moved:page",
    "avi:confluence:deleted:page",
    "avi:confluence:created:attachment",
    "avi:confluence:updated:attachment",
    "avi:confluence:archived:attachment",
    "avi:confluence:unarchived:attachment",
    "avi:confluence:trashed:attachment",
    "avi:confluence:restored:attachment",
    "avi:confluence:deleted:attachment",
    "avi:confluence:updated:space:V2",
    "avi:confluence:deleted:space:V2",
  ],
  jira: [
    "avi:jira:created:issue",
    "avi:jira:updated:issue",
    "avi:jira:deleted:issue",
    "avi:jira:commented:issue",
    "avi:jira:deleted:comment",
    "avi:jira:created:attachment",
    "avi:jira:deleted:attachment",
    "avi:jira:created:issuelink",
    "avi:jira:deleted:issuelink",
  ],
}

const PRODUCT_SCOPES: Record<ForgeProduct, string[]> = {
  confluence: [
    "read:space:confluence",
    "read:page:confluence",
    "read:attachment:confluence",
    "read:confluence-content.summary",
    "write:confluence-content",
    "read:confluence-space.summary",
    "write:confluence-space",
  ],
  // Read only. No scope reads a restricted comment.
  jira: ["read:jira-work"],
}

type BuildForgeAppManifestInput = {
  product: ForgeProduct
  /**
   * Full `ari:cloud:ecosystem::app/...` when redeploying an existing app; omit for
   * first `forge register` (manifest has no `app.id` line until Atlassian assigns one).
   */
  appIdAri: string | null
  /**
   * Public API origin the Forge app should call (no trailing slash), e.g. from
   * `CTXPIPE_PUBLIC_APP_URL` or `AUTH_BASE_URL`. Injected as `remotes[0].baseUrl`.
   */
  remoteBaseUrl: string
}

function buildManifestDocument(
  product: ForgeProduct,
  appIdAri: string | null,
  remoteBaseUrl: string,
) {
  const app: {
    runtime: { name: string; memoryMB: number; architecture: string }
    id?: string
  } = {
    runtime: {
      name: "nodejs24.x",
      memoryMB: 256,
      architecture: "arm64",
    },
  }
  if (appIdAri != null && appIdAri.length > 0) {
    app.id = appIdAri
  }

  return {
    modules: {
      trigger: [
        {
          key: "ctxpipe-remote-forge-lifecycle",
          endpoint: "ctxpipe-remote-events",
          events: [
            "avi:forge:installed:app",
            "avi:forge:upgraded:app",
            ...PRODUCT_EVENTS[product],
          ],
        },
      ],
      scheduledTrigger: [
        {
          key: "ctxpipe-scheduled-token-refresh",
          endpoint: "ctxpipe-token-refresh",
          interval: "hour",
        },
      ],
      endpoint: [
        {
          key: "ctxpipe-remote-events",
          remote: "ctxpipe-backend",
          route: { path: "/api/v1/webhook/atlassian/forge" },
          auth: { appSystemToken: { enabled: true } },
        },
        {
          key: "ctxpipe-token-refresh",
          remote: "ctxpipe-backend",
          route: { path: "/api/v1/webhook/atlassian/forge/token-refresh" },
          auth: { appSystemToken: { enabled: true } },
        },
      ],
    },
    app,
    remotes: [
      {
        key: "ctxpipe-backend",
        baseUrl: remoteBaseUrl,
      },
    ],
    permissions: {
      scopes: ["read:app-system-token", ...PRODUCT_SCOPES[product]],
    },
  }
}

function normalizePublicOrigin(u: string): string {
  return u.trim().replace(/\/$/, "")
}

export function buildForgeAppManifestYml(
  input: BuildForgeAppManifestInput,
): string {
  const base = normalizePublicOrigin(input.remoteBaseUrl)
  if (!base) {
    throw new Error("buildForgeAppManifestYml: remoteBaseUrl is required")
  }
  return stringify(buildManifestDocument(input.product, input.appIdAri, base), {
    lineWidth: 0,
  })
}

/**
 * Normalize `appId` from `connections.config` to a full `app` ARI when present.
 */
export function forgeAppIdToAri(
  appId: string | null | undefined,
): string | null {
  if (appId == null || !String(appId).trim()) return null
  const t = String(appId).trim()
  if (t.startsWith("ari:")) return t
  return `ari:cloud:ecosystem::app/${t.replace(/^app\//, "")}`
}

/** App ARI from a Forge install URL (`/console/install/<app id>`). */
export function forgeAppAriFromInstallUrl(
  url: string | null | undefined,
): string | null {
  const id = url?.match(/\/console\/install\/([0-9a-f-]{36})/i)?.[1]
  return forgeAppIdToAri(id)
}
