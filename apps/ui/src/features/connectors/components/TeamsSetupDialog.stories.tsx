import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, spyOn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import {
  TEAMS_STORY_TEAMS,
  teamsListHandlers,
  teamsPath,
  teamsSetupHandler,
} from "@/mocks/teams-handlers"
import { workspaceListHandler } from "@/mocks/workspace-handlers"
import {
  connectionUsageHandler,
  orgConnectionsHandler,
  workspaceSourceAddHandlers,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { docsWorkspace } from "../../workspaces/workspace-fixtures"
import { TeamsSetupDialog } from "./TeamsSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_teams"
const authorizationUrl =
  "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <TeamsSetupDialog
      orgSlug={orgSlug}
      connectionId={id}
      isOpen
      onOpenChange={() => {}}
      onConnectionIdChange={setId}
    />
  )
}

const startCalls: Array<string | null> = []

const meta = preview.meta({
  title: "Components/Connections/TeamsSetupDialog",
  component: Dialog,
  beforeEach: ({ msw }) => {
    startCalls.length = 0
    msw.use(
      ...signedInHandlers,
      pendingWorkspaceUpgradesHandler({}),
      teamsSetupHandler(),
      ...teamsListHandlers(),
      workspaceListHandler([docsWorkspace]),
      connectionUsageHandler([]),
      http.get(teamsPath("/oauth/start"), ({ request }) => {
        startCalls.push(new URL(request.url).searchParams.get("connectionId"))
        return HttpResponse.json({ authorizationUrl })
      }),
    )
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: { pattern: "orgIndex", orgSlug } satisfies StoryRouteParams,
  },
  args: {},
})

/** The result that the relay page of the popup sends. */
const popupResult = (result: Record<string, string>) =>
  window.postMessage(
    { type: "teams-oauth-complete", orgSlug, ...result },
    window.location.origin,
  )

async function pressConnect(body: ReturnType<typeof within>) {
  await waitFor(() =>
    expect(
      body.getByRole("button", { name: "Connect Microsoft account" }),
    ).toBeVisible(),
  )
  await userEvent.click(
    body.getByRole("button", { name: "Connect Microsoft account" }),
  )
}

/**
 * Microsoft Teams setup dialog at its first step: the admin reads who can see
 * a saved thread, and that Teams sends each message of a team to the app, before
 * Microsoft opens in a new window. The play connects an
 * account and comes back to this step for a result of another organization.
 */
export const Connect = meta.story({
  play: async ({ canvasElement }) => {
    const open = spyOn(window, "open").mockReturnValue(window)
    const body = within(canvasElement.ownerDocument.body)
    await pressConnect(body)
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        authorizationUrl,
        "ctxpipe-teams-oauth",
        expect.any(String),
      ),
    )
    await expect(startCalls).toEqual([null])
    popupResult({ orgSlug: "another-org", connectionId })
    // An error of this org comes after it, so the first result was read.
    popupResult({ type: "teams-oauth-error", error: "Not connected." })
    await waitFor(() => expect(body.getByText("Not connected.")).toBeVisible())
    await pressConnect(body)
    await waitFor(() => expect(body.queryByText("Not connected.")).toBeNull())
    await expect(
      body.getByText(/Everyone in a Workspace can read the threads/),
    ).toBeVisible()
    await expect(
      body.getByText(/Teams sends every message of a team to an app/),
    ).toBeVisible()
  },
})

/**
 * Microsoft Teams setup dialog after Microsoft ended the sign-in, because the
 * company lets only an admin approve an app: the step stays, tells whom to
 * ask, and offers the same button again.
 */
export const AdminApprovalNeeded = meta.story({
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await body.findByRole("button", { name: "Connect Microsoft account" })
    popupResult({
      type: "teams-oauth-error",
      error:
        "Your company lets only an admin approve ctxpipe. Ask a Microsoft Entra admin to approve it, then connect again.",
    })
    await waitFor(() =>
      expect(
        body.getByText(/Ask a Microsoft Entra admin to approve it/),
      ).toBeVisible(),
    )
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * Microsoft Teams setup dialog after the last step: the admin connected an
 * account, chose a Workspace, connected a team and selected its channel, and now
 * merges the pull request that adds the source.
 */
export const ConnectThenAddToWorkspaces = meta.story({
  beforeEach: ({ msw }) => {
    addCalls.length = 0
    msw.use(
      orgConnectionsHandler([{ id: connectionId, type: "teams" }]),
      ...workspaceSourceAddHandlers(addCalls),
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await body.findByRole("button", { name: "Connect Microsoft account" })
    // Microsoft can cut the link to this page: the popup then only saves it.
    const saved = JSON.stringify({
      type: "teams-oauth-complete",
      orgSlug,
      connectionId,
    })
    window.localStorage.setItem("teams-setup-result", saved)
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "teams-setup-result",
        newValue: saved,
      }),
    )
    await body.findByRole("heading", {
      name: "Add Microsoft Teams to Workspaces",
    })
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("button", { name: "Connect team Operations" }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "On-call" }),
    )
    await userEvent.click(
      body.getByRole("button", { name: "Add to Workspaces" }),
    )
    await waitFor(() =>
      expect(
        body.getByRole("heading", { name: "Merge the pull request" }),
      ).toBeVisible(),
    )
    await expect(addCalls[0]?.body).toEqual({
      source: {
        provider: "teams",
        connectionId,
        scope: {
          teams: [
            {
              id: TEAMS_STORY_TEAMS[1]?.id,
              name: "Operations",
              channels: [{ id: "19:opsGeneral@thread.tacv2", name: "On-call" }],
            },
          ],
        },
      },
    })
  },
})

/**
 * Microsoft Teams setup dialog for a connection that Microsoft no longer accepts:
 * the admin opened it with Reconnect on the card, and connects an account of
 * the same company again.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      orgConnectionsHandler([
        { id: connectionId, type: "teams", status: "needs_reconnect" },
      ]),
    )
  },
  play: async ({ canvasElement }) => {
    spyOn(window, "open").mockReturnValue(window)
    const body = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        body.getByText(/Connect again with an account of the same company/),
      ).toBeVisible(),
    )
    await pressConnect(body)
    await waitFor(() => expect(startCalls).toEqual([connectionId]))
  },
})
