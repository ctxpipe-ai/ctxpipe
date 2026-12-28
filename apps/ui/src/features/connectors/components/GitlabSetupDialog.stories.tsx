import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, userEvent, waitFor, within } from "storybook/test"

import {
  gitlabCatalogHandler,
  gitlabStatusHandler,
  gitlabStoryStatus,
} from "@/mocks/gitlab-handlers"
import { signedInHandlers } from "@/mocks/handlers"
import { workspaceListHandler } from "@/mocks/workspace-handlers"
import {
  connectionUsageHandler,
  workspaceSourceAddHandlers,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { docsWorkspace } from "../../workspaces/workspace-fixtures"
import { GitlabSetupDialog } from "./GitlabSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_gitlab"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <GitlabSetupDialog
      orgSlug={orgSlug}
      connectionId={id}
      isOpen
      onOpenChange={() => {}}
      onConnectionIdChange={setId}
    />
  )
}

const meta = preview.meta({
  title: "Components/Connections/GitlabSetupDialog",
  component: Dialog,
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers)
  },
  parameters: {
    app: "root",
    layout: "fullscreen",
    storyRoute: { pattern: "orgIndex", orgSlug } satisfies StoryRouteParams,
    review: { kind: "component" },
  },
  args: {},
})

const calls: { path: string; body: unknown }[] = []
const recordPost = (path: string, response: () => Response) =>
  http.post(
    ({ request }) => new URL(request.url).pathname.endsWith(path),
    async ({ request }) => {
      calls.push({
        path: new URL(request.url).pathname,
        body: await request.json(),
      })
      return response()
    },
  )

/** The step heading, after the modal fades in. */
async function stepHeading(canvasElement: HTMLElement, name: string) {
  const body = within(canvasElement.ownerDocument.body)
  const heading = await body.findByRole("heading", { name })
  await waitFor(() => expect(heading).toBeVisible())
  return body
}

/**
 * GitLab setup dialog, which connects gitlab.com to ctxpipe: the user pastes
 * an access token and moves on to the webhook step.
 */
export const ConnectWithToken = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as AddRepositories.",
    },
  },
  beforeEach: ({ msw }) => {
    msw.use(
      recordPost("/api/v1/connectors/gitlab", () =>
        HttpResponse.json({ connectionId }),
      ),
      gitlabStatusHandler(() => gitlabStoryStatus()),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = await stepHeading(canvasElement, "Connect GitLab")
    const connect = body.getByRole("button", { name: "Connect GitLab" })
    await expect(connect).toBeDisabled()
    // Only the two read scopes.
    await expect(body.getByText("read_api")).toBeVisible()
    await expect(body.getByText("read_repository")).toBeVisible()
    await userEvent.type(body.getByLabelText("Access token"), "glpat-fixture")
    await userEvent.click(connect)
    await stepHeading(canvasElement, "Add the GitLab webhook")
    await expect(body.getByText(gitlabStoryStatus().webhookUrl)).toBeVisible()
    await expect(calls).toEqual([
      {
        path: `/${orgSlug}/api/v1/connectors/gitlab`,
        body: { accessToken: "glpat-fixture" },
      },
    ])
  },
})

/**
 * GitLab setup dialog at the Connect GitLab step: GitLab accepted the token,
 * and ctxpipe refused it because it can write.
 */
export const TokenRefused = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordPost("/api/v1/connectors/gitlab", () =>
        HttpResponse.json(
          { error: "Remove these scopes from the token: api." },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Connect GitLab")
    await userEvent.type(body.getByLabelText("Access token"), "glpat-bad")
    await userEvent.click(body.getByRole("button", { name: "Connect GitLab" }))
    await waitFor(() =>
      expect(
        body.getByText("Remove these scopes from the token: api."),
      ).toBeVisible(),
    )
  },
})

/**
 * GitLab setup dialog at the webhook step: the user gives the path of the
 * group and its signing token, and can now save them.
 */
export const AddWebhook = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(gitlabStatusHandler(() => gitlabStoryStatus()))
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Add the GitLab webhook")
    const save = () => body.getByRole("button", { name: "Save signing token" })
    await userEvent.type(body.getByLabelText("Signing token"), "whsec_fixture")
    await waitFor(() => expect(save()).toBeDisabled())
    await userEvent.type(
      body.getByLabelText("Project or group path"),
      "acme/platform",
    )
    await waitFor(() => expect(save()).toBeEnabled())
  },
})

/**
 * GitLab setup dialog of a connection with no webhook: the user skips the
 * webhook step and gets to the projects and groups.
 */
export const SkipWebhook = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the first state of AddToWorkspaces.",
    },
  },
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      gitlabStatusHandler(() => gitlabStoryStatus()),
      gitlabCatalogHandler,
      workspaceListHandler([docsWorkspace]),
      connectionUsageHandler([]),
      pendingWorkspaceUpgradesHandler({}),
    )
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Add the GitLab webhook")
    await userEvent.click(body.getByRole("button", { name: "Skip" }))
    await stepHeading(canvasElement, "Add repositories")
    await expect(
      body.getByText(/looks for a push one time each hour/),
    ).toBeVisible()
    await userEvent.click(
      body.getByRole("button", { name: "Add merge requests and issues" }),
    )
    await stepHeading(canvasElement, "Add GitLab to Workspaces")
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await waitFor(() =>
      expect(body.getByRole("checkbox", { name: "acme/web" })).toBeVisible(),
    )
  },
})

/**
 * GitLab setup dialog at the Add repositories step, after the webhook: the
 * user reads how to add repositories, and can add the webhook of one more
 * project.
 */
export const AddRepositories = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    let webhookConfigured = false
    msw.use(
      gitlabStatusHandler(() => gitlabStoryStatus({ webhookConfigured })),
      recordPost("/api/v1/connectors/gitlab/signing-tokens", () => {
        webhookConfigured = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = await stepHeading(canvasElement, "Add the GitLab webhook")
    await userEvent.type(
      body.getByLabelText("Project or group path"),
      "acme/platform",
    )
    await userEvent.type(body.getByLabelText("Signing token"), "whsec_fixture")
    await userEvent.click(
      body.getByRole("button", { name: "Save signing token" }),
    )
    await stepHeading(canvasElement, "Add repositories")
    await expect(calls).toEqual([
      {
        path: `/${orgSlug}/api/v1/connectors/gitlab/signing-tokens`,
        body: {
          connectionId,
          path: "acme/platform",
          signingToken: "whsec_fixture",
        },
      },
    ])
    await expect(
      body.getByRole("button", { name: "Add another webhook" }),
    ).toBeVisible()
  },
})

/**
 * GitLab setup dialog of a connection with no webhook: the user replaces the
 * access token from the webhook step.
 */
export const ReplaceTokenWithNoWebhook = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as ReplaceToken.",
    },
  },
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(gitlabStatusHandler(() => gitlabStoryStatus()))
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Add the GitLab webhook")
    await userEvent.click(
      body.getByRole("button", { name: "Replace the access token" }),
    )
    await stepHeading(canvasElement, "Replace the access token")
  },
})

/**
 * GitLab setup dialog of a working connection: before the last day of the
 * token, the user replaces it, and the signing tokens stay.
 */
export const ReplaceToken = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      gitlabStatusHandler(() => gitlabStoryStatus({ webhookConfigured: true })),
    )
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Add repositories")
    await userEvent.click(body.getByRole("button", { name: "Replace token" }))
    await stepHeading(canvasElement, "Replace the access token")
    await expect(
      body.queryByText(/GitLab does not accept the saved token/),
    ).toBeNull()
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * GitLab setup dialog after Add merge requests and issues: the user selected a
 * project and a group for a Workspace, and the pull request waits for a merge.
 */
export const AddToWorkspaces = meta.story({
  name: "Add GitLab to Workspaces",
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      gitlabStatusHandler(() => gitlabStoryStatus({ webhookConfigured: true })),
      gitlabCatalogHandler,
      workspaceListHandler([docsWorkspace]),
      connectionUsageHandler([]),
      pendingWorkspaceUpgradesHandler({}),
      ...workspaceSourceAddHandlers(addCalls),
    )
  },
  play: async ({ canvasElement }) => {
    addCalls.length = 0
    const body = await stepHeading(canvasElement, "Add repositories")
    await userEvent.click(
      body.getByRole("button", { name: "Add merge requests and issues" }),
    )
    await stepHeading(canvasElement, "Add GitLab to Workspaces")
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "acme/web" }),
    )
    await userEvent.click(body.getByRole("checkbox", { name: "acme/platform" }))
    await userEvent.click(
      body.getByRole("button", { name: "Add to Workspaces" }),
    )
    await stepHeading(canvasElement, "Merge the pull request")
    await expect(addCalls).toEqual([
      {
        method: "POST",
        path: `/${orgSlug}/api/v1/workspaces/${docsWorkspace.slug}/sources`,
        body: {
          source: {
            provider: "gitlab",
            connectionId,
            scope: { projects: ["acme/web"], groups: ["acme/platform"] },
          },
        },
      },
    ])
  },
})

/**
 * GitLab setup dialog of a revoked connection: GitLab refuses the saved token,
 * and the dialog asks for a new one.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(gitlabStatusHandler(() => gitlabStoryStatus({ status: "revoked" })))
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Connect GitLab")
    await expect(
      body.getByText(/GitLab does not accept the saved token/),
    ).toBeVisible()
  },
})

/**
 * GitLab setup dialog of a revoked connection: the user pastes a new token for
 * the same connection, and the signing tokens stay.
 */
export const ReconnectWithToken = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as AddRepositories.",
    },
  },
  args: { connectionId },
  beforeEach: ({ msw }) => {
    let status: "installed" | "revoked" = "revoked"
    msw.use(
      gitlabStatusHandler(() =>
        gitlabStoryStatus({ status, webhookConfigured: true }),
      ),
      recordPost("/api/v1/connectors/gitlab", () => {
        status = "installed"
        return HttpResponse.json({ connectionId })
      }),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = await stepHeading(canvasElement, "Connect GitLab")
    await expect(
      body.getByText(/GitLab does not accept the saved token/),
    ).toBeVisible()
    await userEvent.type(body.getByLabelText("Access token"), "glpat-new")
    await userEvent.click(body.getByRole("button", { name: "Connect GitLab" }))
    await stepHeading(canvasElement, "Add repositories")
    await expect(calls).toEqual([
      {
        path: `/${orgSlug}/api/v1/connectors/gitlab`,
        body: { accessToken: "glpat-new", connectionId },
      },
    ])
  },
})
