import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import {
  snykOrganizationsHandler,
  snykProjectsHandler,
  snykStatusHandler,
  snykStoryProjects,
  snykStoryStatus,
} from "@/mocks/snyk-handlers"
import { workspaceListHandler } from "@/mocks/workspace-handlers"
import {
  connectionUsageHandler,
  workspaceSourceAddHandlers,
  workspaceSourceList,
  workspaceSourcesHandler,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { docsWorkspace } from "../../workspaces/workspace-fixtures"
import { SnykSetupDialog } from "./SnykSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_snyk"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string; reconnect?: boolean }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <SnykSetupDialog
      orgSlug={orgSlug}
      connectionId={id}
      reconnect={props.reconnect}
      isOpen
      onOpenChange={() => {}}
      onConnectionIdChange={setId}
    />
  )
}

const meta = preview.meta({
  title: "Components/Connections/SnykSetupDialog",
  component: Dialog,
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, pendingWorkspaceUpgradesHandler({}))
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: { pattern: "orgIndex", orgSlug } satisfies StoryRouteParams,
  },
  args: {},
})

const calls: unknown[] = []
const recordConnect = (response: () => Response) =>
  http.post(
    ({ request }) =>
      new URL(request.url).pathname === `/${orgSlug}/api/v1/connectors/snyk`,
    async ({ request }) => {
      calls.push(await request.json())
      return response()
    },
  )

async function visible(element: HTMLElement) {
  // The modal fades in; wait until the step is visible.
  await waitFor(() => expect(element).toBeVisible())
  return element
}

const workspacesHandlers = [
  snykStatusHandler(snykStoryStatus()),
  workspaceListHandler([docsWorkspace]),
  connectionUsageHandler([]),
  snykOrganizationsHandler(),
  snykProjectsHandler(),
]

const REFUSED =
  "Snyk refused the read of the ignored issues. Check that the token did not end, that SNYK-US-01 is the region of your Snyk account, that the organization has the Snyk Enterprise plan, and that the token has the permissions View Organization, View Project, View Project History, and View Ignores."

/**
 * Snyk setup dialog, where the admin selects a Snyk region and pastes the
 * token of a service account: Snyk accepts the token and the dialog moves to the
 * Workspaces step.
 */
export const ConnectWithToken = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() => HttpResponse.json({ connectionId })),
      ...workspacesHandlers,
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    const token = await visible(
      await body.findByLabelText("Service account token"),
    )
    const connect = body.getByRole("button", { name: "Connect Snyk" })
    await expect(connect).toBeDisabled()
    // The plan comes before the token field.
    await expect(body.getByText(/needs the Snyk Enterprise plan/)).toBeVisible()
    await expect(body.getByText("Group Viewer")).toBeVisible()
    await userEvent.click(body.getByRole("button", { name: /Snyk region/ }))
    await userEvent.click(
      await body.findByRole("option", { name: "SNYK-EU-01 (app.eu.snyk.io)" }),
    )
    // The link opens Snyk in the selected region.
    await waitFor(() =>
      expect(body.getByRole("link", { name: /^Snyk/ })).toHaveAttribute(
        "href",
        "https://app.eu.snyk.io",
      ),
    )
    await userEvent.type(token, "snyk-token")
    await userEvent.click(connect)
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Add Snyk to Workspaces" }),
      ).toBeVisible(),
    )
    await expect(calls).toEqual([
      { region: "SNYK-EU-01", apiToken: "snyk-token" },
    ])
  },
})

/**
 * Snyk setup dialog at the Connect Snyk step: the admin pressed Connect
 * Snyk, and the error names the plan and the
 * permissions that the token needs.
 */
export const TokenRefused = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() =>
        HttpResponse.json({ error: REFUSED }, { status: 400 }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.type(
      await visible(await body.findByLabelText("Service account token")),
      "snyk-token",
    )
    await userEvent.click(body.getByRole("button", { name: "Connect Snyk" }))
    await waitFor(() => expect(body.getByText(REFUSED)).toBeVisible())
    await expect(
      body.getByRole("heading", { name: "Connect Snyk" }),
    ).toBeVisible()
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * The Snyk setup dialog waits after the admin merged a source change on GitHub.
 * The dialog checks for the new source while the Workspace still has the old list.
 */
export const AddToWorkspaces = meta.story({
  name: "Add Snyk to Workspaces",
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(...workspacesHandlers, ...workspaceSourceAddHandlers(addCalls))
  },
  play: async ({ canvasElement, msw }) => {
    addCalls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(
      await body.findByRole("heading", { name: "Add Snyk to Workspaces" }),
    )
    const add = body.getByRole("button", { name: "Add to Workspaces" })
    await expect(add).toBeDisabled()
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "acme/web:package.json" }),
    )
    await userEvent.click(add)
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Merge the pull request" }),
      ).toBeVisible(),
    )
    // GitHub no longer lists the pull request. The next poll reads the old sources.
    msw.use(workspaceSourcesHandler(workspaceSourceList()))
    await waitFor(
      () => {
        expect(
          body.getByRole("heading", { name: "Waiting for Workspace sources" }),
        ).toBeVisible()
        expect(body.getByText("Checking for changes")).toBeVisible()
        expect(body.getByText(/a few minutes/)).toBeVisible()
        expect(body.getByRole("link", { name: /^acme\/docs#7/ })).toBeVisible()
        expect(body.queryByText("Merged")).toBeNull()
      },
      { timeout: 10_000 },
    )
    await expect(addCalls).toEqual([
      {
        method: "POST",
        path: `/${orgSlug}/api/v1/workspaces/${docsWorkspace.slug}/sources`,
        body: {
          source: {
            provider: "snyk",
            connectionId,
            scope: { projects: [snykStoryProjects.web] },
          },
        },
      },
    ])
  },
})

/**
 * Snyk setup dialog for a revoked connection: Snyk no longer accepts the
 * saved token, and the admin enters a new one. The region cannot
 * change.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      snykStatusHandler(snykStoryStatus({ status: "revoked" })),
      recordConnect(() => HttpResponse.json({ connectionId })),
    )
  },
  play: async ({ canvasElement }) => {
    calls.length = 0
    const body = within(canvasElement.ownerDocument.body)
    await visible(await body.findByText(/Snyk does not accept the saved token/))
    const region = body.getByLabelText("Snyk region")
    await expect(region).toHaveValue("SNYK-EU-01 (app.eu.snyk.io)")
    await expect(region).toHaveAttribute("readonly")
    await userEvent.type(
      body.getByLabelText("Service account token"),
      "snyk-new-token",
    )
    await userEvent.click(body.getByRole("button", { name: "Connect Snyk" }))
    await waitFor(() =>
      expect(calls).toEqual([
        { region: "SNYK-EU-01", apiToken: "snyk-new-token", connectionId },
      ]),
    )
  },
})

/**
 * Snyk setup dialog opened from Replace the token on a connected
 * card: it opens at the token, and a saved token moves it to the Workspaces.
 */
export const ReplaceToken = meta.story({
  args: { connectionId, reconnect: true },
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as ConnectWithToken.",
    },
  },
  beforeEach: ({ msw }) => {
    msw.use(
      recordConnect(() => HttpResponse.json({ connectionId })),
      ...workspacesHandlers,
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    const token = await visible(
      await body.findByLabelText("Service account token"),
    )
    await expect(body.queryByText(/does not accept/)).toBeNull()
    await userEvent.type(token, "snyk-new-token")
    await userEvent.click(body.getByRole("button", { name: "Connect Snyk" }))
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Add Snyk to Workspaces" }),
      ).toBeVisible(),
    )
  },
})
