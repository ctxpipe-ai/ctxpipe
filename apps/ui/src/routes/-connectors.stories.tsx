import { delay, HttpResponse, http } from "msw"
import type { SetupWorker } from "msw/browser"
import { expect, userEvent, waitFor, within } from "storybook/test"

import { connectionAnchorId } from "@/features/connectors/connectionAnchor"
import { docsWorkspace } from "@/features/workspaces/workspace-fixtures"
import {
  atlassianCapabilitiesHandler,
  atlassianOauthHandler,
} from "@/mocks/atlassian-handlers"
import { azureDevOpsSetupHandler } from "@/mocks/azure-devops-handlers"
import {
  buildkiteStatusHandler,
  buildkiteStoryStatus,
} from "@/mocks/buildkite-handlers"
import { googleDriveSetupHandler } from "@/mocks/google-drive-handlers"
import { githubAppInstalledHandlers, signedInHandlers } from "@/mocks/handlers"
import { linearOauthAppHandler } from "@/mocks/linear-handlers"
import { plainStatusHandler, plainStoryStatus } from "@/mocks/plain-handlers"
import { teamsSetupHandler } from "@/mocks/teams-handlers"
import {
  sideNavHandlers,
  workspaceListHandler,
} from "@/mocks/workspace-handlers"
import { workspaceIngestionHandlers } from "@/mocks/workspace-ingestion-handlers"
import {
  activeMemberRoleHandler,
  connectionUsageHandler,
} from "@/mocks/workspace-sources-handlers"
import {
  pendingWorkspaceUpgradesHandler,
  upgradeItemFixture,
} from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../.storybook/decorators/with-story-route"
import preview from "../../.storybook/preview"
import { ConnectorsPageContent } from "./$orgSlug.connectors"

const orgSlug = "acme"

const connectorsRoute = {
  pattern: "orgConnectors",
  orgSlug,
} satisfies StoryRouteParams

const meta = preview.meta({
  title: "Pages/Connections",
  tags: ["page"],
  beforeEach: ({ msw }) => {
    msw.use(
      ...signedInHandlers,
      activeMemberRoleHandler("admin"),
      ...workspaceIngestionHandlers({}),
      pendingWorkspaceUpgradesHandler({}),
      // A story adds its handlers after these, so they win.
      // The reads that most stories share: the Workspaces of the side
      // nav and their chats, the GitHub App, the Linear OAuth app of the
      // host, and the Workspaces that use a connection (none).
      ...sideNavHandlers(),
      ...githubAppInstalledHandlers,
      linearOauthAppHandler(),
      connectionUsageHandler([]),
    )
  },
  parameters: {
    app: "org",
    layout: "fullscreen",
    review: { kind: "page" },
    route: "/$orgSlug/connectors",
  },
})

/**
 * Connectors page, where an admin adds and manages the sources of the org: the
 * org has no connections yet.
 */
export const Empty = meta.story({
  render: () => <ConnectorsPageContent orgSlug={orgSlug} />,
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) => {
          const p = new URL(request.url).pathname
          return p === `/${orgSlug}/api/v1/connectors`
        },
        () => HttpResponse.json({ items: [] }),
      ),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
})

/**
 * Connectors page, where an admin adds and manages the sources of the org: the
 * connection list is still loading.
 */
export const Loading = meta.story({
  render: () => <ConnectorsPageContent orgSlug={orgSlug} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    // The story router renders its first route after an async load.
    await waitFor(
      () =>
        expect(
          canvas.getByRole("navigation", { name: "Main navigation" }),
        ).toBeVisible(),
      { timeout: 15_000 },
    )
    expect(canvas.getByText("Loading connectors")).toBeInTheDocument()
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) => {
          const p = new URL(request.url).pathname
          return p === `/${orgSlug}/api/v1/connectors`
        },
        async () => {
          await delay("infinite")
          return HttpResponse.json({ items: [] })
        },
      ),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
})

const forgeId = "conn_forge_1"
const githubId = "conn_github_1"
const slackId = "conn_slack_1"
const linearId = "conn_linear_1"
const notionId = "conn_notion_1"
const pagerdutyId = "conn_pagerduty_1"

const connectionItems = [
  {
    id: githubId,
    type: "github" as const,
    status: "connected" as const,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-02T00:00:00.000Z",
  },
  {
    id: forgeId,
    type: "forge" as const,
    status: "connected" as const,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-02T00:00:00.000Z",
  },
  {
    id: slackId,
    type: "slack" as const,
    status: "connected" as const,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-02T00:00:00.000Z",
  },
  {
    id: linearId,
    type: "linear" as const,
    status: "connected" as const,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-02T00:00:00.000Z",
  },
  {
    id: notionId,
    type: "notion" as const,
    status: "connected" as const,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-02T00:00:00.000Z",
  },
  {
    id: pagerdutyId,
    type: "pagerduty" as const,
    status: "connected" as const,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-02T00:00:00.000Z",
  },
]

const atlassianStatusComplete = {
  isLinked: true,
  isInstalled: true,
  installationStatus: "installed",
  isGithubLinked: true,
  selectedSpaceCount: 1,
  syncTargetConfigured: true,
  syncTarget: {
    repositoryId: "repo_1",
    repositoryName: "acme/ingest",
    branch: "main",
  },
  selectedSpaces: [{ spaceKey: "ENG", spaceName: "Engineering" }],
  setupPhase: "live",
  pendingConfigPullUrl: null,
  pendingConfigPrCreating: false,
}

const notionStatusComplete = {
  isInstalled: true,
  installationStatus: "installed",
  workspaceName: "Acme",
  isGithubLinked: true,
  selectedResourceCount: 2,
  syncTargetConfigured: true,
  setupPhase: "live",
  pendingConfigPullUrl: null,
  pendingConfigPrCreating: false,
  syncTarget: {
    repositoryId: "repo_1",
    repositoryName: "acme/ingest",
    branch: "main",
  },
}

const linearStatusComplete = {
  isInstalled: true,
  installationStatus: "installed",
  workspaceName: "Acme Product",
  isGithubLinked: true,
  selectedScopeCount: 4,
  setupPhase: "live",
  pendingConfigPullUrl: null,
  pendingConfigPrCreating: false,
  syncTarget: {
    repositoryId: "repo_1",
    repositoryName: "acme/ingest",
    githubConnectionId: githubId,
    branch: "main",
  },
}

const pagerdutyStatusComplete = {
  isInstalled: true,
  installationStatus: "installed",
  accountName: "Acme",
  accountSubdomain: "acme",
  region: "us",
  isGithubLinked: true,
  selectedServiceCount: 3,
  syncTargetConfigured: true,
  setupPhase: "live",
  pendingConfigPullUrl: null,
  pendingConfigPrCreating: false,
  syncTarget: {
    repositoryId: "repo_1",
    repositoryName: "acme/ingest",
    branch: "main",
    githubConnectionId: githubId,
  },
  oauthAppSaved: false,
  globalPagerdutyOAuthConfigured: true,
  oauthCallbackUrl:
    "https://app.example.com/api/v1/integrations/pagerduty/callback",
}

const slackStatusComplete = {
  isInstalled: true,
  installationStatus: "installed",
  teamName: "Acme Workspace",
  isGithubLinked: true,
  setupPhase: "live",
  syncTarget: {
    repositoryId: "repo_1",
    repositoryName: "acme/ctxpipe-context",
    branch: "main",
    githubConnectionId: githubId,
  },
}

const githubInstallationComplete = {
  id: githubId,
  installationId: 12345,
  accountSlug: "acme-corp",
  ingestionRepositoryCount: 3,
}

function connectorsListHandler() {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors`,
    () => HttpResponse.json({ items: connectionItems }),
  )
}

function atlassianStatusHandler(status: object) {
  return http.get(
    ({ request }) => {
      const u = new URL(request.url)
      return (
        u.pathname.endsWith("/api/v1/connectors/atlassian/status") &&
        u.searchParams.get("connectionId") === forgeId
      )
    },
    () => HttpResponse.json(status),
  )
}

function notionStatusHandler(status: object) {
  return http.get(
    ({ request }) => {
      const u = new URL(request.url)
      return (
        u.pathname.endsWith("/api/v1/connectors/notion/status") &&
        u.searchParams.get("connectionId") === notionId
      )
    },
    () => HttpResponse.json(status),
  )
}

function linearStatusHandler(status: object) {
  return http.get(
    ({ request }) => {
      const u = new URL(request.url)
      return (
        u.pathname.endsWith("/api/v1/connectors/linear/status") &&
        u.searchParams.get("connectionId") === linearId
      )
    },
    () => HttpResponse.json(status),
  )
}

function pagerdutyStatusHandler(status: object) {
  return http.get(
    ({ request }) => {
      const u = new URL(request.url)
      return (
        u.pathname.endsWith("/api/v1/connectors/pagerduty/status") &&
        u.searchParams.get("connectionId") === pagerdutyId
      )
    },
    () => HttpResponse.json(status),
  )
}

function slackStatusHandler(status: object) {
  return http.get(
    ({ request }) => {
      const u = new URL(request.url)
      return (
        u.pathname.includes("/api/v1/connectors/slack/status") &&
        u.searchParams.get("connectionId") === slackId
      )
    },
    () => HttpResponse.json(status),
  )
}

function githubInstallationHandler(body: object | null) {
  return http.get(
    ({ request }) => {
      const u = new URL(request.url)
      return (
        u.pathname.includes("/api/v1/github/installation") &&
        u.searchParams.get("connectionId") === githubId
      )
    },
    () => HttpResponse.json(body),
  )
}

function statusFailed(pathnameSuffix: string, connectionId: string) {
  return http.get(
    ({ request }) => {
      const u = new URL(request.url)
      return (
        u.pathname.endsWith(pathnameSuffix) &&
        u.searchParams.get("connectionId") === connectionId
      )
    },
    () => new HttpResponse(null, { status: 500 }),
  )
}

const pageRender = () => <ConnectorsPageContent orgSlug={orgSlug} />

/**
 * Connectors page, where an admin adds and manages the sources of the org:
 * every connector is set up, and the user opens each card to see its account.
 */
export const Full = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      connectorsListHandler(),
      atlassianStatusHandler(atlassianStatusComplete),
      atlassianOauthHandler({ oauthAppSaved: true }, forgeId),
      notionStatusHandler(notionStatusComplete),
      githubInstallationHandler(githubInstallationComplete),
      linearStatusHandler(linearStatusComplete),
      slackStatusHandler(slackStatusComplete),
      pagerdutyStatusHandler(pagerdutyStatusComplete),
      // An expanded card reads "Used in" and the Workspace list.
      connectionUsageHandler([]),
      workspaceListHandler([]),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByRole("button", { name: "Notion" })
    // The head of each connector tile opens its details.
    const expanders = canvas.getAllByRole("button", {
      name: /^(GitHub|Confluence|Notion|Linear|Slack|PagerDuty)$/,
    })
    await expect(expanders).toHaveLength(6)
    for (const expander of expanders) await userEvent.click(expander)
    // A connection has no scope of its own: each Workspace has one, and
    // "Used in" lists it (ADR-050). The card shows the account only.
    await waitFor(() =>
      expect(canvas.getAllByText("Account")).toHaveLength(expanders.length),
    )
    await expect(canvas.queryAllByText("Scope")).toHaveLength(0)
  },
})

/**
 * Connectors page, where an admin adds and manages the sources of the org: each
 * Workspace is below the newest format, so no source can be saved. The page
 * links to the upgrade and turns off Add connection before a connect flow
 * starts (CTX-935).
 */
export const NeedsFormatUpgrade = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      activeMemberRoleHandler("owner"),
      connectorsListHandler(),
      atlassianStatusHandler(atlassianStatusComplete),
      atlassianOauthHandler({ oauthAppSaved: true }, forgeId),
      notionStatusHandler(notionStatusComplete),
      githubInstallationHandler(githubInstallationComplete),
      linearStatusHandler(linearStatusComplete),
      slackStatusHandler(slackStatusComplete),
      pagerdutyStatusHandler(pagerdutyStatusComplete),
      connectionUsageHandler([]),
      workspaceListHandler([docsWorkspace]),
      pendingWorkspaceUpgradesHandler({ docs: [upgradeItemFixture()] }),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByText("Upgrade a Workspace before you add a source")
    await expect(
      canvas.getByRole("link", { name: "Review upgrade: Docs" }),
    ).toHaveAttribute("href", "/acme/ws/docs?pane=settings#upgrades")
    await expect(
      canvas.getByRole("button", { name: "Add connection" }),
    ).toBeDisabled()
  },
})

/**
 * Connectors page, where an admin adds and manages the sources of the org: the
 * Workspace is below the newest format and the scan wrote no upgrade row yet,
 * so Add connection is off. The Workspace read gives the format, so the page
 * blocks the start.
 */
export const NeedsFormatUpgradeNoRowYet = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      activeMemberRoleHandler("owner"),
      connectorsListHandler(),
      atlassianStatusHandler(atlassianStatusComplete),
      atlassianOauthHandler({ oauthAppSaved: true }, forgeId),
      notionStatusHandler(notionStatusComplete),
      githubInstallationHandler(githubInstallationComplete),
      linearStatusHandler(linearStatusComplete),
      slackStatusHandler(slackStatusComplete),
      pagerdutyStatusHandler(pagerdutyStatusComplete),
      connectionUsageHandler([]),
      workspaceListHandler([docsWorkspace]),
      pendingWorkspaceUpgradesHandler({}, undefined, {
        formats: { docs: 0 },
      }),
    )
  },
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as NeedsFormatUpgrade.",
    },
    storyRoute: connectorsRoute,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByText("Upgrade a Workspace before you add a source")
    await expect(
      canvas.getByRole("button", { name: "Add connection" }),
    ).toBeDisabled()
  },
})

/**
 * Connectors page of a member in an org with no connection: the Docs Workspace
 * needs the format upgrade first, so the notice asks the member to upgrade and
 * Add connection is off. The empty state offers no start either.
 */
export const NeedsFormatUpgradeNoConnections = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      activeMemberRoleHandler("member"),
      http.get(
        ({ request }) =>
          new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors`,
        () => HttpResponse.json({ items: [] }),
      ),
      workspaceListHandler([docsWorkspace]),
      pendingWorkspaceUpgradesHandler({ docs: [upgradeItemFixture()] }),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByText("Upgrade a Workspace before you add a source")
    await waitFor(() => expect(canvas.getByText("Ask an admin")).toBeVisible())
    await expect(
      canvas.getByRole("button", { name: "Add connection" }),
    ).toBeDisabled()
  },
})

/**
 * Connectors page, where an admin connects the tools of the org: the GitHub App
 * install and the Linear connection are not finished, so each row shows its
 * next step.
 */
export const InProgress = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      connectorsListHandler(),
      githubInstallationHandler(null),
      atlassianOauthHandler({ oauthAppSaved: true }, forgeId),
      atlassianStatusHandler({
        isLinked: true,
        isInstalled: true,
        installationStatus: "installed",
        isGithubLinked: false,
        selectedSpaceCount: 0,
        syncTargetConfigured: false,
        syncTarget: null,
        selectedSpaces: [],
      }),
      linearStatusHandler({
        isInstalled: false,
        installationStatus: null,
        workspaceName: null,
        isGithubLinked: false,
        selectedScopeCount: 0,
        setupPhase: "draft",
        pendingConfigPullUrl: null,
        pendingConfigPrCreating: false,
        syncTarget: null,
      }),
      notionStatusHandler({
        isInstalled: true,
        installationStatus: "installed",
        workspaceName: "Acme",
        isGithubLinked: true,
        selectedResourceCount: 2,
        syncTargetConfigured: true,
        setupPhase: "awaiting_merge",
        pendingConfigPullUrl: "https://github.com/acme/ingest/pull/42",
        pendingConfigPrCreating: false,
        syncTarget: notionStatusComplete.syncTarget,
      }),
      slackStatusHandler({
        ...slackStatusComplete,
        isGithubLinked: false,
        setupPhase: "draft",
        syncTarget: null,
      }),
      pagerdutyStatusHandler({
        ...pagerdutyStatusComplete,
        isGithubLinked: true,
        syncTargetConfigured: true,
        selectedServiceCount: 2,
        setupPhase: "awaiting_merge",
        pendingConfigPullUrl: "https://github.com/acme/ingest/pull/43",
      }),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
})

/**
 * Connectors page, where an admin adds and manages the sources of the org: some
 * connections are healthy, some failed to sync or to save the config.
 */
export const MixedHealth = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      connectorsListHandler(),
      githubInstallationHandler(githubInstallationComplete),
      atlassianOauthHandler({ oauthAppSaved: true }, forgeId),
      atlassianStatusHandler({
        isLinked: false,
        isInstalled: false,
        installationStatus: null,
        isGithubLinked: false,
        selectedSpaceCount: 0,
        syncTargetConfigured: false,
        syncTarget: null,
        selectedSpaces: [],
      }),
      linearStatusHandler({
        ...linearStatusComplete,
        setupPhase: "sync_failed",
      }),
      notionStatusHandler({
        ...notionStatusComplete,
        setupPhase: "config_failed",
      }),
      slackStatusHandler(slackStatusComplete),
      pagerdutyStatusHandler({
        ...pagerdutyStatusComplete,
        setupPhase: "sync_failed",
      }),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
})

/**
 * Connectors page, where an admin adds and manages the sources of the org: the
 * status of each connector failed to load.
 */
export const CouldntLoad = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      connectorsListHandler(),
      atlassianOauthHandler({ oauthAppSaved: true }, forgeId),
      statusFailed("/api/v1/github/installation", githubId),
      statusFailed("/api/v1/connectors/atlassian/status", forgeId),
      statusFailed("/api/v1/connectors/linear/status", linearId),
      statusFailed("/api/v1/connectors/notion/status", notionId),
      statusFailed("/api/v1/connectors/slack/status", slackId),
      statusFailed("/api/v1/connectors/pagerduty/status", pagerdutyId),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
})

/**
 * Connectors page, where an admin adds and manages the sources of the org: the
 * Atlassian account link comes back, the Confluence setup opens again, and its
 * install link failed to load. The alert keeps its detail inside the box and
 * hides the signed query (CTX-1263).
 */
export const ReopensConfluenceWizardAfterAccountLink = meta.story({
  render: () => <ConnectorsPageContent orgSlug={orgSlug} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body)
    // The dialog can mount again while the status loads, which detaches the
    // first heading. Query again on each try, so the check reads the live one.
    await waitFor(() =>
      expect(
        page.getByRole("heading", { name: "Set up Confluence connector" }),
      ).toBeVisible(),
    )
    // The alert says one short sentence. The technical detail is behind
    // "Show details", stays inside the alert box (CTX-1263), and never shows
    // the signed query of the install link.
    const title = await page.findByText(
      "Could not load the hosted install link",
      {},
      { timeout: 10_000 },
    )
    const alert = title.closest<HTMLElement>('[role="alert"]')
    if (!alert) throw new Error("No alert around the title")
    await userEvent.click(
      within(alert).getByRole("button", { name: "Show details" }),
    )
    await expect(
      await within(alert).findByText(/Runtime fallback/),
    ).toBeVisible()
    await expect(alert).not.toHaveTextContent("signature=")
    await document.fonts.ready
    await waitFor(() =>
      expect(alert.scrollWidth).toBeLessThanOrEqual(alert.clientWidth),
    )
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors`,
        () => HttpResponse.json({ items: [] }),
      ),
      // The OAuth app is saved, and the install link fails to load.
      atlassianOauthHandler({ oauthAppSaved: true }, "con_forge_story"),
      atlassianCapabilitiesHandler("error", "con_forge_story"),
      http.get(
        ({ request }) =>
          new URL(request.url).pathname.endsWith(
            "/api/v1/connectors/atlassian/status",
          ),
        () =>
          HttpResponse.json({
            isLinked: true,
            isInstalled: false,
            installationStatus: null,
            isGithubLinked: false,
            selectedSpaceCount: 0,
            syncTargetConfigured: false,
            setupPhase: "draft",
            pendingConfigPullUrl: null,
            pendingConfigPrCreating: false,
            syncTarget: null,
            selectedSpaces: [],
          }),
      ),
    )
  },
  parameters: {
    storyRoute: {
      pattern: "orgConnectors",
      orgSlug,
      search: "?atlassianConnectionId=con_forge_story",
    } satisfies StoryRouteParams,
  },
})

/**
 * Resolves when MSW has sent a mocked response to a request for each of
 * `paths` (the end of the pathname). Under CI load, MSW can take more than the
 * 1 s of a `waitFor` to answer the first requests of a page. Call it in
 * `beforeEach`, which runs before the story renders and sends its requests.
 */
function mockedResponses(worker: SetupWorker, paths: string[]) {
  return Promise.all(
    paths.map(
      (path) =>
        new Promise<void>((resolve) => {
          const listener = ({ request }: { request: Request }) => {
            if (!new URL(request.url).pathname.endsWith(path)) return
            worker.events.removeListener("response:mocked", listener)
            resolve()
          }
          worker.events.on("response:mocked", listener)
        }),
    ),
  )
}

/**
 * Resolves when each animation of the page that has an end has ended, for
 * example the fade-in of a modal. Under CI load, a fade-in of 100 ms can take
 * more than the 1 s of a `waitFor`. A canceled animation also counts as ended.
 */
async function animationsEnded(doc: Document) {
  await Promise.all(
    doc
      .getAnimations()
      .filter(
        (animation) =>
          animation.effect?.getComputedTiming().endTime !== Infinity,
      )
      .map((animation) => animation.finished.catch(() => undefined)),
  )
}

/**
 * Connectors page, where an admin adds and manages the sources of the org: one
 * Buildkite connection has its own card, and the catalog opens the setup of a
 * second one with empty fields.
 */
export const BuildkiteFromCatalog = meta.story({
  render: pageRender,
  beforeEach: ({ msw, loaded }) => {
    // The play reads it from the same story context.
    loaded.firstCard = mockedResponses(msw, [
      `/${orgSlug}/api/v1/connectors`,
      "/api/v1/connectors/buildkite/status",
    ])
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors`,
        () =>
          HttpResponse.json({
            items: [
              {
                id: "conn_buildkite_1",
                type: "buildkite",
                displayName: "acme",
                status: "connected",
                createdAt: "2025-01-01T00:00:00.000Z",
                updatedAt: "2025-01-02T00:00:00.000Z",
              },
            ],
          }),
      ),
      buildkiteStatusHandler(buildkiteStoryStatus({ webhookConfigured: true })),
      // The org shell lists the Workspaces.
      workspaceListHandler([]),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
  play: async ({ canvasElement, loaded }) => {
    const body = within(canvasElement.ownerDocument.body)
    // The card comes after MSW answers the list and the status.
    await loaded.firstCard
    await waitFor(() =>
      expect(
        body.getByRole("button", { name: "Buildkite connector actions" }),
      ).toBeVisible(),
    )
    await expect(body.queryByText("GitHub")).toBeNull()
    await userEvent.click(body.getByRole("button", { name: "Add connection" }))
    await userEvent.click(
      await body.findByRole("button", {
        name: "Add another Buildkite connection",
      }),
    )
    await body.findByRole("heading", { name: "Set up Buildkite connector" })
    // The modal fades in; wait until the fade-in ends.
    await animationsEnded(canvasElement.ownerDocument)
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Set up Buildkite connector" }),
      ).toBeVisible(),
    )
    await expect(body.getByLabelText("Organization slug")).toHaveValue("")
  },
})

/**
 * Connectors page, where an admin adds and manages the sources of the org: one
 * Plain connection has its own card, and the catalog opens the setup of a
 * second one with empty fields.
 */
export const PlainFromCatalog = meta.story({
  render: pageRender,
  beforeEach: ({ msw, loaded }) => {
    // The play reads it from the same story context.
    loaded.firstCard = mockedResponses(msw, [
      `/${orgSlug}/api/v1/connectors`,
      "/api/v1/connectors/plain/status",
    ])
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors`,
        () =>
          HttpResponse.json({
            items: [
              {
                id: "conn_plain_1",
                type: "plain",
                displayName: "Acme Support",
                status: "connected",
                createdAt: "2025-01-01T00:00:00.000Z",
                updatedAt: "2025-01-02T00:00:00.000Z",
              },
            ],
          }),
      ),
      plainStatusHandler(plainStoryStatus()),
      // The org shell lists the Workspaces.
      workspaceListHandler([]),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
  play: async ({ canvasElement, loaded }) => {
    const body = within(canvasElement.ownerDocument.body)
    // The card comes after MSW answers the list and the status.
    await loaded.firstCard
    await waitFor(() =>
      expect(
        body.getByRole("button", { name: "Plain connector actions" }),
      ).toBeVisible(),
    )
    await expect(body.queryByText("GitHub")).toBeNull()
    await userEvent.click(body.getByRole("button", { name: "Add connection" }))
    await userEvent.click(
      await body.findByRole("button", { name: "Add another Plain connection" }),
    )
    await body.findByRole("heading", { name: "Set up Plain connector" })
    // The modal fades in; wait until the fade-in ends.
    await animationsEnded(canvasElement.ownerDocument)
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Set up Plain connector" }),
      ).toBeVisible(),
    )
    await expect(body.getByLabelText("API key")).toHaveValue("")
  },
})

/**
 * Connectors page of a self-hosted ctxpipe without a Google Cloud project: the
 * admin chose Google Drive in the catalog, and the setup says that the operator
 * must add the settings first.
 */
export const GoogleDriveNotConfigured = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors`,
        () =>
          HttpResponse.json({
            items: [
              {
                id: "conn_drive_1",
                type: "google-drive",
                displayName: "Robin Lee",
                status: "connected",
                createdAt: "2025-01-01T00:00:00.000Z",
                updatedAt: "2025-01-02T00:00:00.000Z",
              },
            ],
          }),
      ),
      googleDriveSetupHandler(false),
      // The org shell lists the Workspaces.
      workspaceListHandler([]),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    // The saved connection keeps its card, so the admin can remove it.
    await body.findByRole("button", { name: "Google Drive connector actions" })
    await userEvent.click(body.getByRole("button", { name: "Add connection" }))
    await userEvent.click(
      await body.findByRole("button", {
        name: "Add another Google Drive connection",
      }),
    )
    await body.findByText(
      "Google Drive is not set up on this ctxpipe deployment",
    )
    await animationsEnded(canvasElement.ownerDocument)
    await waitFor(() =>
      expect(
        body.getByRole("link", { name: /how to set up Google Drive/ }),
      ).toBeVisible(),
    )
    await expect(
      body.queryByRole("button", { name: "Connect Google Drive" }),
    ).toBeNull()
  },
})

/**
 * Connectors page of a self-hosted ctxpipe without a Microsoft Entra app: the
 * admin chose Azure DevOps in the catalog, and the setup says that the operator
 * must add the settings first.
 */
export const AzureDevOpsNotConfigured = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors`,
        () =>
          HttpResponse.json({
            items: [
              {
                id: "conn_azure_1",
                type: "azure-devops",
                displayName: "Robin Lee",
                status: "connected",
                createdAt: "2025-01-01T00:00:00.000Z",
                updatedAt: "2025-01-02T00:00:00.000Z",
              },
            ],
          }),
      ),
      azureDevOpsSetupHandler(false),
      // The org shell lists the Workspaces.
      workspaceListHandler([]),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    // The saved connection keeps its card, so the admin can remove it.
    await body.findByRole("button", { name: "Azure DevOps connector actions" })
    await userEvent.click(body.getByRole("button", { name: "Add connection" }))
    await userEvent.click(
      await body.findByRole("button", {
        name: "Add another Azure DevOps connection",
      }),
    )
    await body.findByText(
      "Azure DevOps is not set up on this ctxpipe deployment",
    )
    await animationsEnded(canvasElement.ownerDocument)
    await waitFor(() =>
      expect(
        body.getByRole("link", { name: /how to set up Azure DevOps/ }),
      ).toBeVisible(),
    )
    await expect(
      body.queryByRole("button", { name: "Connect Microsoft account" }),
    ).toBeNull()
  },
})

/**
 * Connectors page of a self-hosted ctxpipe without a Teams bot: the
 * admin chose Microsoft Teams in the catalog, and the setup says that the operator
 * must add the settings first.
 */
export const TeamsNotConfigured = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors`,
        () =>
          HttpResponse.json({
            items: [
              {
                id: "conn_teams_1",
                type: "teams",
                displayName: "Robin Lee",
                status: "connected",
                createdAt: "2025-01-01T00:00:00.000Z",
                updatedAt: "2025-01-02T00:00:00.000Z",
              },
            ],
          }),
      ),
      teamsSetupHandler(false),
      // The org shell lists the Workspaces.
      workspaceListHandler([]),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    // The saved connection keeps its card, so the admin can remove it.
    await body.findByRole("button", {
      name: "Microsoft Teams connector actions",
    })
    await userEvent.click(body.getByRole("button", { name: "Add connection" }))
    await userEvent.click(
      await body.findByRole("button", {
        name: "Add another Microsoft Teams connection",
      }),
    )
    await body.findByText(
      "Microsoft Teams is not set up on this ctxpipe deployment",
    )
    await animationsEnded(canvasElement.ownerDocument)
    await waitFor(() =>
      expect(
        body.getByRole("link", { name: /how to set up Microsoft Teams/ }),
      ).toBeVisible(),
    )
    await expect(
      body.queryByRole("button", { name: "Connect Microsoft account" }),
    ).toBeNull()
  },
})

const linearRevokedId = "conn_linear_revoked"
const linearDraftId = "conn_linear_draft"

function linearStatusFor(connectionId: string, status: object) {
  return http.get(
    ({ request }) => {
      const u = new URL(request.url)
      return (
        u.pathname.endsWith("/api/v1/connectors/linear/status") &&
        u.searchParams.get("connectionId") === connectionId
      )
    },
    () => HttpResponse.json(status),
  )
}

/**
 * Connectors page, where an admin adds and manages the sources of the org: of
 * two Linear connections, one needs a reconnect and one has an unfinished
 * setup. The catalog shows the worst state, and Fix moves the focus to the card
 * of the connection that needs the reconnect.
 */
export const FixFromCatalog = meta.story({
  render: pageRender,
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors`,
        () =>
          HttpResponse.json({
            items: [
              {
                id: githubId,
                type: "github",
                displayName: "acme-corp",
                status: "connected",
                createdAt: "2025-01-01T00:00:00.000Z",
                updatedAt: "2025-01-02T00:00:00.000Z",
              },
              {
                id: linearDraftId,
                type: "linear",
                displayName: null,
                status: "setup_pending",
                createdAt: "2025-01-02T00:00:00.000Z",
                updatedAt: "2025-01-02T00:00:00.000Z",
              },
              {
                id: linearRevokedId,
                type: "linear",
                displayName: "Acme Platform",
                status: "needs_reconnect",
                createdAt: "2025-01-03T00:00:00.000Z",
                updatedAt: "2025-01-03T00:00:00.000Z",
              },
            ],
          }),
      ),
      githubInstallationHandler(githubInstallationComplete),
      linearStatusFor(linearRevokedId, {
        ...linearStatusComplete,
        isInstalled: false,
        installationStatus: "revoked",
        workspaceName: "Acme Platform",
      }),
      linearStatusFor(linearDraftId, {
        isInstalled: false,
        installationStatus: null,
        workspaceName: null,
        isGithubLinked: true,
        selectedScopeCount: 0,
        setupPhase: "draft",
        pendingConfigPullUrl: null,
        pendingConfigPrCreating: false,
        syncTarget: null,
      }),
      connectionUsageHandler([]),
      workspaceListHandler([]),
    )
  },
  parameters: {
    storyRoute: connectorsRoute,
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        body.getByRole("button", { name: "Linear connector actions" }),
      ).toBeVisible(),
    )
    await userEvent.click(body.getByRole("button", { name: "Add connection" }))
    const dialog = await body.findByRole("dialog", { name: "Add connection" })
    await waitFor(() =>
      expect(within(dialog).getByText("Needs reconnect")).toBeVisible(),
    )
    await expect(
      within(dialog).getByRole("button", {
        name: "Add another Linear connection",
      }),
    ).toBeVisible()
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Fix Linear" }),
    )
    await waitFor(() =>
      expect(
        body.queryByRole("dialog", { name: "Add connection" }),
      ).not.toBeInTheDocument(),
    )
    // The card of the connection gets the focus and a mark that is not
    // only a color: the head of the tile says that it needs attention.
    const doc = canvasElement.ownerDocument
    const expand = (connectionId: string) => {
      const card = doc.getElementById(connectionAnchorId(connectionId))
      if (!card) throw new Error(`No card for ${connectionId}`)
      return within(card).getByRole("button", { name: "Linear" })
    }
    await waitFor(() => expect(expand(linearRevokedId)).toHaveFocus())
    await expect(expand(linearRevokedId)).toHaveAccessibleDescription(
      "Needs your attention",
    )
    await expect(expand(linearDraftId)).not.toHaveAccessibleDescription(
      "Needs your attention",
    )
    // The mark goes after a moment; the focus stays.
    await waitFor(
      () => expect(expand(linearRevokedId)).not.toHaveAccessibleDescription(),
      { timeout: 4000 },
    )
    await expect(expand(linearRevokedId)).toHaveFocus()
  },
})
