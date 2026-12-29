import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, spyOn, userEvent, waitFor, within } from "storybook/test"

import {
  bitbucketCatalogHandler,
  bitbucketStatusHandler,
  bitbucketStoryStatus,
} from "@/mocks/bitbucket-handlers"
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
import { BitbucketSetupDialog } from "./BitbucketSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_bitbucket"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <BitbucketSetupDialog
      orgSlug={orgSlug}
      connectionId={id}
      isOpen
      onOpenChange={() => {}}
      onConnectionIdChange={setId}
    />
  )
}

const meta = preview.meta({
  title: "Components/Connections/BitbucketSetupDialog",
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
 * Bitbucket setup dialog, which connects bitbucket.org to ctxpipe: the user pastes
 * an access token, names a repository, and moves on to the webhook step.
 */
export const ConnectWithToken = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as AddRepositories.",
    },
  },
  beforeEach: ({ msw }) => {
    msw.use(
      recordPost("/api/v1/connectors/bitbucket", () =>
        HttpResponse.json({ connectionId }),
      ),
      bitbucketStatusHandler(() => bitbucketStoryStatus()),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = await stepHeading(canvasElement, "Connect Bitbucket")
    const connect = () =>
      body.getByRole("button", { name: "Connect Bitbucket" })
    await expect(connect()).toBeDisabled()
    // Only the two read scopes.
    await expect(body.getByText("Repositories: Read")).toBeVisible()
    await expect(body.getByText("Pull requests: Read")).toBeVisible()
    await userEvent.type(body.getByLabelText("Access token"), "token-fixture")
    await waitFor(() => expect(connect()).toBeDisabled())
    await userEvent.type(body.getByLabelText("Repository"), "acme/web")
    await userEvent.click(connect())
    await stepHeading(canvasElement, "Add the Bitbucket webhook")
    await expect(
      body.getByText(bitbucketStoryStatus().webhookUrl),
    ).toBeVisible()
    await expect(calls).toEqual([
      {
        path: `/${orgSlug}/api/v1/connectors/bitbucket`,
        body: { accessToken: "token-fixture", repository: "acme/web" },
      },
    ])
  },
})

/**
 * Bitbucket setup dialog at the Connect Bitbucket step: Bitbucket accepted the token,
 * and ctxpipe refused it because it can write.
 */
export const TokenRefused = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordPost("/api/v1/connectors/bitbucket", () =>
        HttpResponse.json(
          {
            error:
              "Remove these scopes from the token: pullrequest:write. ctxpipe only reads.",
          },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Connect Bitbucket")
    await userEvent.type(body.getByLabelText("Access token"), "token-bad")
    await userEvent.type(body.getByLabelText("Repository"), "acme/web")
    await userEvent.click(
      body.getByRole("button", { name: "Connect Bitbucket" }),
    )
    await waitFor(() =>
      expect(
        body.getByText(
          "Remove these scopes from the token: pullrequest:write. ctxpipe only reads.",
        ),
      ).toBeVisible(),
    )
  },
})

/**
 * Bitbucket setup dialog at the webhook step: the browser made one secret for
 * the webhooks of all repositories, and the user copies it with the URL.
 */
export const AddWebhook = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(bitbucketStatusHandler(() => bitbucketStoryStatus()))
    // The screenshot needs the same secret each time.
    const random = spyOn(crypto, "getRandomValues").mockImplementation(
      (bytes) => {
        const view = bytes as Uint8Array
        for (let index = 0; index < view.length; index += 1)
          view[index] = (index * 89 + 47) % 256
        return bytes
      },
    )
    return () => random.mockRestore()
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Add the Bitbucket webhook")
    await expect(body.getByText(/^2f88e1[0-9a-f]{58}$/)).toBeVisible()
    await expect(
      body.getByRole("button", { name: "Save webhook secret" }),
    ).toBeEnabled()
  },
})

/**
 * Bitbucket setup dialog, for the webhook of one more repository: the user
 * takes the secret of the first webhook, and can make a new one that stops it.
 */
export const AddAnotherWebhook = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      bitbucketStatusHandler(() =>
        bitbucketStoryStatus({ webhookConfigured: true }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Add repositories")
    await userEvent.click(
      body.getByRole("button", { name: "Add another webhook" }),
    )
    await stepHeading(canvasElement, "Add the Bitbucket webhook")
    await expect(
      body.getByText(/paste the secret of your first webhook/),
    ).toBeVisible()
    await expect(
      body.queryByRole("button", { name: "Save webhook secret" }),
    ).toBeNull()
    await expect(
      body.getByText(/ctxpipe then refuses the old one/),
    ).toBeVisible()
    await expect(
      body.getByRole("button", { name: "Make a new secret" }),
    ).toBeVisible()
    await expect(
      body.getByRole("button", { name: "Continue to repositories" }),
    ).toBeVisible()
  },
})

/**
 * Bitbucket setup dialog of a connection with a webhook: the user lost the
 * secret and makes a new one, and reads that the old one stops.
 */
export const NewWebhookSecret = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: the secret is random, and AddWebhook shows the step.",
    },
  },
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      bitbucketStatusHandler(() =>
        bitbucketStoryStatus({ webhookConfigured: true }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Add repositories")
    await userEvent.click(
      body.getByRole("button", { name: "Add another webhook" }),
    )
    await stepHeading(canvasElement, "Add the Bitbucket webhook")
    await userEvent.click(
      body.getByRole("button", { name: "Make a new secret" }),
    )
    await waitFor(() =>
      expect(
        body.getByText(/refuses each webhook that still has the old one/),
      ).toBeVisible(),
    )
  },
})

/**
 * Bitbucket setup dialog of a connection with no webhook: the user skips the
 * webhook step and gets to the repositories.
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
      bitbucketStatusHandler(() => bitbucketStoryStatus()),
      bitbucketCatalogHandler,
      workspaceListHandler([docsWorkspace]),
      connectionUsageHandler([]),
      pendingWorkspaceUpgradesHandler({}),
    )
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Add the Bitbucket webhook")
    await userEvent.click(body.getByRole("button", { name: "Skip" }))
    await stepHeading(canvasElement, "Add repositories")
    await expect(
      body.getByText(/looks for a push one time each hour/),
    ).toBeVisible()
    await userEvent.click(
      body.getByRole("button", { name: "Add pull requests" }),
    )
    await stepHeading(canvasElement, "Add Bitbucket to Workspaces")
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await waitFor(() =>
      expect(body.getByRole("checkbox", { name: "acme/web" })).toBeVisible(),
    )
  },
})

/**
 * Bitbucket setup dialog at the Add repositories step, after the webhook: the
 * user reads how to add repositories, and can add the webhook of one more
 * repository.
 */
export const AddRepositories = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    let webhookConfigured = false
    msw.use(
      bitbucketStatusHandler(() => bitbucketStoryStatus({ webhookConfigured })),
      recordPost("/api/v1/connectors/bitbucket/webhook-secret", () => {
        webhookConfigured = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = await stepHeading(canvasElement, "Add the Bitbucket webhook")
    await userEvent.click(
      body.getByRole("button", { name: "Save webhook secret" }),
    )
    await stepHeading(canvasElement, "Add repositories")
    await expect(calls).toEqual([
      {
        path: `/${orgSlug}/api/v1/connectors/bitbucket/webhook-secret`,
        body: {
          connectionId,
          // The 32 random bytes that the dialog shows.
          secret: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      },
    ])
    await expect(
      body.getByRole("button", { name: "Add another webhook" }),
    ).toBeVisible()
  },
})

/**
 * Bitbucket setup dialog of a connection with no webhook: the user replaces the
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
    msw.use(bitbucketStatusHandler(() => bitbucketStoryStatus()))
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Add the Bitbucket webhook")
    await userEvent.click(
      body.getByRole("button", { name: "Replace the access token" }),
    )
    await stepHeading(canvasElement, "Replace the access token")
  },
})

/**
 * Bitbucket setup dialog of a working connection: before the last day of the
 * token, the user replaces it, and the webhook secret stays.
 */
export const ReplaceToken = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      bitbucketStatusHandler(() =>
        bitbucketStoryStatus({ webhookConfigured: true }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Add repositories")
    await userEvent.click(body.getByRole("button", { name: "Replace token" }))
    await stepHeading(canvasElement, "Replace the access token")
    await expect(
      body.queryByText(/Bitbucket does not accept the saved token/),
    ).toBeNull()
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * Bitbucket setup dialog after Add pull requests: the user selected two
 * repositories for a Workspace, and the pull request waits for a merge.
 */
export const AddToWorkspaces = meta.story({
  name: "Add Bitbucket to Workspaces",
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      bitbucketStatusHandler(() =>
        bitbucketStoryStatus({ webhookConfigured: true }),
      ),
      bitbucketCatalogHandler,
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
      body.getByRole("button", { name: "Add pull requests" }),
    )
    await stepHeading(canvasElement, "Add Bitbucket to Workspaces")
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "acme/web" }),
    )
    await userEvent.click(body.getByRole("checkbox", { name: "acme/api" }))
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
            provider: "bitbucket",
            connectionId,
            scope: { repositories: ["acme/web", "acme/api"] },
          },
        },
      },
    ])
  },
})

/**
 * Bitbucket setup dialog of a revoked connection: Bitbucket refuses the saved token,
 * and the dialog asks for a new one.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      bitbucketStatusHandler(() => bitbucketStoryStatus({ status: "revoked" })),
    )
  },
  play: async ({ canvasElement }) => {
    const body = await stepHeading(canvasElement, "Connect Bitbucket")
    await expect(
      body.getByText(/Bitbucket does not accept the saved token/),
    ).toBeVisible()
  },
})

/**
 * Bitbucket setup dialog of a revoked connection: the user pastes a new token for
 * the same connection, and the webhook secret stays.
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
      bitbucketStatusHandler(() =>
        bitbucketStoryStatus({ status, webhookConfigured: true }),
      ),
      recordPost("/api/v1/connectors/bitbucket", () => {
        status = "installed"
        return HttpResponse.json({ connectionId })
      }),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = await stepHeading(canvasElement, "Connect Bitbucket")
    await expect(
      body.getByText(/Bitbucket does not accept the saved token/),
    ).toBeVisible()
    await userEvent.type(body.getByLabelText("Access token"), "token-new")
    await userEvent.click(
      body.getByRole("button", { name: "Connect Bitbucket" }),
    )
    await stepHeading(canvasElement, "Add repositories")
    await expect(calls).toEqual([
      {
        path: `/${orgSlug}/api/v1/connectors/bitbucket`,
        body: {
          accessToken: "token-new",
          repository: "acme/web",
          connectionId,
        },
      },
    ])
  },
})
