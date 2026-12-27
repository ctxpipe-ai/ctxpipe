import { HttpResponse, http } from "msw"
import { expect, fn, spyOn, userEvent, waitFor, within } from "storybook/test"

import type { JiraConnectorStatus } from "@/features/connectors/queries/jira-connector"
import { atlassianOauthHandler } from "@/mocks/atlassian-handlers"
import { signedInHandlers } from "@/mocks/handlers"
import {
  jiraCapabilitiesHandler,
  jiraCatalogHandler,
  jiraStatusHandler,
  jiraStoryStatus,
} from "@/mocks/jira-handlers"
import { workspaceListHandler } from "@/mocks/workspace-handlers"
import {
  connectionUsageHandler,
  workspaceSourceAddHandlers,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../../.storybook/decorators/with-story-route"
import preview from "../../../../../.storybook/preview"
import { docsWorkspace } from "../../../workspaces/workspace-fixtures"
import { JiraSetupDialog } from "./JiraSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_jira"
const installUrl =
  "https://developer.atlassian.com/console/install/6e1f0b52-0000-4000-8000-00000000000a"
const calls: unknown[] = []
const addCalls: { method: string; path: string; body: unknown }[] = []
/** The state of the server. A request of a play changes it. */
let current: JiraConnectorStatus

const pending = (overrides: Partial<JiraConnectorStatus> = {}) =>
  jiraStoryStatus({ status: "pending", siteHost: null, ...overrides })

const serve = (status: JiraConnectorStatus) => {
  calls.length = 0
  current = status
  return jiraStatusHandler(() => current)
}
const managed = atlassianOauthHandler(
  { oauthAppSaved: false, globalAtlassianOAuthConfigured: true },
  connectionId,
)
const recordInstall = http.post(
  ({ request }) =>
    new URL(request.url).pathname ===
    `/${orgSlug}/api/v1/connectors/jira/installation`,
  ({ request }) => {
    calls.push(Object.fromEntries(new URL(request.url).searchParams))
    return HttpResponse.json({ id: connectionId })
  },
)

const meta = preview.meta({
  title: "Components/Connections/JiraSetupDialog",
  component: JiraSetupDialog,
  args: { orgSlug, connectionId, isOpen: true, onOpenChange: fn() },
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, pendingWorkspaceUpgradesHandler({}), managed)
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: { pattern: "orgIndex", orgSlug } satisfies StoryRouteParams,
  },
})

const bodyOf = (canvasElement: HTMLElement) =>
  within(canvasElement.ownerDocument.body)
/** The modal fades in, so wait until the step is visible. */
async function heading(canvasElement: HTMLElement, name: string) {
  const element = await bodyOf(canvasElement).findByRole("heading", { name })
  await waitFor(() => expect(element).toBeVisible())
}

/**
 * Jira setup dialog at its first step on hosted ctxpipe: the admin links the
 * Atlassian account that will install the Jira app.
 */
export const LinkAccount = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(serve(pending({ isLinked: false })))
  },
  play: async ({ canvasElement }) => {
    await heading(canvasElement, "Link Atlassian account")
    await expect(
      bodyOf(canvasElement).getByText(/install the Forge app in Jira/),
    ).toBeVisible()
  },
})

/**
 * Jira setup dialog after the admin pressed Install Jira app: the Atlassian
 * page is open in a new window, and the dialog waits until Atlassian confirms
 * the install.
 */
export const InstallAndWait = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      serve(pending()),
      jiraCapabilitiesHandler(installUrl),
      recordInstall,
    )
    const open = spyOn(window, "open").mockReturnValue(null)
    return () => open.mockRestore()
  },
  play: async ({ canvasElement }) => {
    await heading(canvasElement, "Install the Jira app")
    await userEvent.click(
      await bodyOf(canvasElement).findByRole("button", {
        name: "Install Jira app",
      }),
    )
    await heading(canvasElement, "Waiting for installation")
    await expect(calls).toEqual([{ connectionId }])
    await expect(window.open).toHaveBeenCalledWith(
      installUrl,
      "ctxpipe-forge-install",
      expect.any(String),
    )
  },
})

/**
 * Jira setup dialog on a self-hosted ctxpipe: the last try to install the app
 * failed because the account is no admin of the site, and the admin can change
 * the fields and try again.
 */
export const SelfHostedInstallFailed = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      serve(
        pending({
          siteHost: "acme.atlassian.net",
          provisionStatus: "failed",
          provisionMessage:
            "This Atlassian account cannot install apps on the Jira site. Use the account of a Jira admin, then try again.",
        }),
      ),
      atlassianOauthHandler({ oauthAppSaved: true }, connectionId),
      jiraCapabilitiesHandler(null),
    )
  },
  play: async ({ canvasElement }) => {
    const body = bodyOf(canvasElement)
    await heading(canvasElement, "Install the Jira app")
    await waitFor(() =>
      expect(body.getByLabelText("Jira site")).toHaveValue(
        "acme.atlassian.net",
      ),
    )
    await expect(
      body.getByText(/Use the account of a Jira admin/),
    ).toBeVisible()
    await expect(
      body.getByRole("button", { name: "Install Jira app" }),
    ).toBeDisabled()
  },
})

/**
 * Jira setup dialog on a self-hosted ctxpipe after the admin gave the site, the
 * email and the API token: ctxpipe registers the app and installs it, and the
 * dialog waits.
 */
export const SelfHostedInstalling = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      serve(pending()),
      atlassianOauthHandler({ oauthAppSaved: true }, connectionId),
      jiraCapabilitiesHandler(null),
      http.post(
        ({ request }) =>
          new URL(request.url).pathname.endsWith("/connectors/jira/provision"),
        async ({ request }) => {
          calls.push(await request.json())
          current = pending({
            siteHost: "acme.atlassian.net",
            provisionStatus: "running",
          })
          return new HttpResponse(null, { status: 202 })
        },
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = bodyOf(canvasElement)
    await heading(canvasElement, "Install the Jira app")
    await userEvent.type(
      await body.findByLabelText("Jira site"),
      "acme.atlassian.net",
    )
    await userEvent.type(
      body.getByLabelText("Atlassian account email"),
      "robin@example.com",
    )
    await userEvent.type(body.getByLabelText("Forge API token"), "token-1")
    await userEvent.click(
      body.getByRole("button", { name: "Install Jira app" }),
    )
    await waitFor(() =>
      expect(
        body.getByText(/registers the app and installs it on your site/),
      ).toBeVisible(),
    )
    await expect(calls).toEqual([
      {
        connectionId,
        siteHost: "acme.atlassian.net",
        forgeOperatorEmail: "robin@example.com",
        forgeApiToken: "token-1",
      },
    ])
  },
})

/**
 * Jira setup dialog opened from Reconnect Jira: Jira refuses the app of the
 * connection, for example after an uninstall, and the admin installs it again.
 */
export const Reconnect = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      serve(jiraStoryStatus({ status: "revoked" })),
      jiraCapabilitiesHandler(installUrl),
    )
  },
  play: async ({ canvasElement }) => {
    await heading(canvasElement, "Install the Jira app")
    await expect(
      bodyOf(canvasElement).getByText(/Install it again on the same site/),
    ).toBeVisible()
    await bodyOf(canvasElement).findByRole("button", {
      name: "Install Jira app",
    })
  },
})

/**
 * Jira setup dialog after the admin added a project to a Workspace: ctxpipe
 * opened a pull request, and the admin merges it to start the sync.
 */
export const AddToWorkspaces = meta.story({
  name: "Add Jira to Workspaces",
  beforeEach: ({ msw }) => {
    addCalls.length = 0
    msw.use(
      serve(jiraStoryStatus()),
      workspaceListHandler([docsWorkspace]),
      connectionUsageHandler([]),
      jiraCatalogHandler,
      ...workspaceSourceAddHandlers(addCalls),
    )
  },
  play: async ({ canvasElement }) => {
    const body = bodyOf(canvasElement)
    await heading(canvasElement, "Add Jira to Workspaces")
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "Engineering (ENG)" }),
    )
    await userEvent.click(
      body.getByRole("button", { name: "Add to Workspaces" }),
    )
    await heading(canvasElement, "Merge the pull request")
    await expect(addCalls).toEqual([
      {
        method: "POST",
        path: `/${orgSlug}/api/v1/workspaces/${docsWorkspace.slug}/sources`,
        body: {
          source: {
            provider: "jira",
            connectionId,
            scope: { projects: ["ENG"] },
          },
        },
      },
    ])
  },
})
