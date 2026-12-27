import { HttpResponse, http } from "msw"
import { useState } from "react"
import { expect, spyOn, userEvent, waitFor, within } from "storybook/test"

import {
  GOOGLE_DRIVE_STORY_FILES,
  googleDriveFilesHandler,
  googleDrivePath,
  googleDriveSetupHandler,
} from "@/mocks/google-drive-handlers"
import { signedInHandlers } from "@/mocks/handlers"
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
import { GoogleDriveSetupDialog } from "./GoogleDriveSetupDialog"

const orgSlug = "acme"
const connectionId = "con_story_drive"
const authorizationUrl = "https://accounts.google.com/o/oauth2/v2/auth"

/** The dialog with its connection id in state, as the Connectors page holds it. */
function Dialog(props: { connectionId?: string }) {
  const [id, setId] = useState(props.connectionId)
  return (
    <GoogleDriveSetupDialog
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
  title: "Components/Connections/GoogleDriveSetupDialog",
  component: Dialog,
  beforeEach: ({ msw }) => {
    startCalls.length = 0
    msw.use(
      ...signedInHandlers,
      pendingWorkspaceUpgradesHandler({}),
      googleDriveSetupHandler(),
      googleDriveFilesHandler(),
      workspaceListHandler([docsWorkspace]),
      connectionUsageHandler([]),
      http.get(googleDrivePath("/oauth/start"), ({ request }) => {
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
    { type: "google-drive-oauth-complete", orgSlug, ...result },
    window.location.origin,
  )

async function pressConnect(body: ReturnType<typeof within>) {
  await waitFor(() =>
    expect(
      body.getByRole("button", { name: "Connect Google account" }),
    ).toBeVisible(),
  )
  await userEvent.click(
    body.getByRole("button", { name: "Connect Google account" }),
  )
}

/**
 * Google Drive setup dialog at its first step: the admin reads who can see the
 * picked files before Google opens in a new window. The play connects an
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
        "ctxpipe-google-drive-oauth",
        expect.any(String),
      ),
    )
    await expect(startCalls).toEqual([null])
    popupResult({ orgSlug: "another-org", connectionId })
    // An error of this org comes after it, so the first result was read.
    popupResult({ type: "google-drive-oauth-error", error: "Not connected." })
    await waitFor(() => expect(body.getByText("Not connected.")).toBeVisible())
    await pressConnect(body)
    await waitFor(() => expect(body.queryByText("Not connected.")).toBeNull())
    await expect(
      body.getByText(/Everyone in a Workspace can read the files/),
    ).toBeVisible()
  },
})

/**
 * Google Drive setup dialog, where the admin pressed Cancel on the page of
 * Google: the step stays, says that ctxpipe got no access, and offers the same
 * button again.
 */
export const ConsentRefused = meta.story({
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await body.findByRole("button", { name: "Connect Google account" })
    popupResult({
      type: "google-drive-oauth-error",
      error:
        "You did not give ctxpipe access to Google Drive. Connect again to continue.",
    })
    await waitFor(() =>
      expect(body.getByText(/You did not give ctxpipe access/)).toBeVisible(),
    )
  },
})

const addCalls: { method: string; path: string; body: unknown }[] = []

/**
 * Google Drive setup dialog after the last step: the admin connected an
 * account, chose a Workspace and one picked file, and now merges the pull
 * request that adds the source.
 */
export const ConnectThenAddToWorkspaces = meta.story({
  beforeEach: ({ msw }) => {
    addCalls.length = 0
    msw.use(
      orgConnectionsHandler([{ id: connectionId, type: "google-drive" }]),
      ...workspaceSourceAddHandlers(addCalls),
    )
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    await body.findByRole("button", { name: "Connect Google account" })
    // Google can cut the link to this page: the popup then only saves it.
    const saved = JSON.stringify({
      type: "google-drive-oauth-complete",
      orgSlug,
      connectionId,
    })
    window.localStorage.setItem("google-drive-setup-result", saved)
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "google-drive-setup-result",
        newValue: saved,
      }),
    )
    await body.findByRole("heading", { name: "Add Google Drive to Workspaces" })
    await userEvent.click(
      await body.findByRole("checkbox", { name: docsWorkspace.displayName }),
    )
    await userEvent.click(
      await body.findByRole("checkbox", { name: "Launch plan" }),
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
        provider: "google-drive",
        connectionId,
        scope: {
          files: [
            { id: GOOGLE_DRIVE_STORY_FILES[0]?.id, title: "Launch plan" },
          ],
        },
      },
    })
  },
})

/**
 * Google Drive setup dialog for a connection that Google no longer accepts: the
 * admin opened it with Reconnect on the card, and connects the same account
 * again.
 */
export const Reconnect = meta.story({
  args: { connectionId },
  beforeEach: ({ msw }) => {
    msw.use(
      orgConnectionsHandler([
        { id: connectionId, type: "google-drive", status: "needs_reconnect" },
      ]),
    )
  },
  play: async ({ canvasElement }) => {
    spyOn(window, "open").mockReturnValue(window)
    const body = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        body.getByText(/Connect again with the same Google account/),
      ).toBeVisible(),
    )
    await pressConnect(body)
    await waitFor(() => expect(startCalls).toEqual([connectionId]))
  },
})
