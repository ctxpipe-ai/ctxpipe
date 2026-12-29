import { HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import {
  bitbucketStatusHandler,
  bitbucketStoryStatus,
} from "@/mocks/bitbucket-handlers"
import { signedInHandlers } from "@/mocks/handlers"
import {
  activeMemberRoleHandler,
  connectionUsageHandler,
  connectionUsageItem,
} from "@/mocks/workspace-sources-handlers"
import { pendingWorkspaceUpgradesHandler } from "@/mocks/workspace-upgrades-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { BitbucketConnectionCard } from "./BitbucketConnectionCard"

const orgSlug = "acme"
const connectionId = "con_story_bitbucket"
const onOpenSetup = fn()

const meta = preview.meta({
  title: "Components/Connections/BitbucketCard",
  component: BitbucketConnectionCard,
  args: { orgSlug, connectionId, onOpenSetup },
  beforeEach: ({ msw }) => {
    msw.use(
      ...signedInHandlers,
      activeMemberRoleHandler("admin"),
      pendingWorkspaceUpgradesHandler({}),
      connectionUsageHandler([
        connectionUsageItem({ workspaceSlug: "docs", workspaceName: "Docs" }),
      ]),
    )
  },
  render: (args) => (
    <div className="max-w-xl p-6">
      <BitbucketConnectionCard {...args} />
    </div>
  ),
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: { pattern: "orgIndex", orgSlug } satisfies StoryRouteParams,
  },
})

/** Opens the card, then presses its action, which must open the setup. */
async function pressAction(canvasElement: HTMLElement, name: string) {
  const canvas = within(canvasElement.ownerDocument.body)
  onOpenSetup.mockClear()
  await userEvent.click(canvas.getByRole("button", { name: "Bitbucket" }))
  const [action] = await canvas.findAllByRole("button", {
    name: new RegExp(`^${name}`),
  })
  if (!action) throw new Error(`No ${name} action`)
  await userEvent.click(action)
  await expect(onOpenSetup).toHaveBeenCalledTimes(1)
}

/**
 * Bitbucket connection card on the Connectors page: connected with a webhook,
 * card open with the Manage action.
 */
export const Connected = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      bitbucketStatusHandler(() =>
        bitbucketStoryStatus({ webhookConfigured: true }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByText("Connected")
    await pressAction(canvasElement, "Manage")
    // The workspace of the repository that the setup checked.
    await expect(canvas.getByText("acme")).toBeVisible()
  },
})

/**
 * Bitbucket connection card on the Connectors page: connected with no webhook, so
 * the card says that ctxpipe looks for a push each hour and syncs pull
 * requests once a day, and offers Add the webhook.
 */
export const WebhookMissing = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(bitbucketStatusHandler(() => bitbucketStoryStatus()))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByText("Connected")
    await pressAction(canvasElement, "Add the webhook")
    await waitFor(() =>
      expect(
        canvas.getByText(/looks for a push one time each hour/),
      ).toBeVisible(),
    )
  },
})

/**
 * Bitbucket connection card on the Connectors page: Bitbucket refuses the saved
 * token, so the status is Needs reconnect and the card offers a reconnect.
 */
export const Revoked = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      bitbucketStatusHandler(() => bitbucketStoryStatus({ status: "revoked" })),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByText("Needs reconnect")
    await pressAction(canvasElement, "Reconnect Bitbucket")
    await waitFor(() =>
      expect(
        canvas.getByText(/Bitbucket does not accept the saved token/),
      ).toBeVisible(),
    )
  },
})

const deleted = fn()

/**
 * Bitbucket connection card on the Connectors page: the user removes the
 * connector through the actions menu and a confirm dialog.
 */
export const Remove = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends on the collapsed card, which the Connectors page removes.",
    },
  },
  beforeEach: ({ msw }) => {
    msw.use(
      bitbucketStatusHandler(() =>
        bitbucketStoryStatus({ webhookConfigured: true }),
      ),
      http.delete(
        ({ request }) =>
          new URL(request.url).pathname.endsWith(
            "/api/v1/connectors/bitbucket",
          ),
        ({ request }) => {
          deleted(new URL(request.url).searchParams.get("connectionId"))
          return new HttpResponse(null, { status: 204 })
        },
      ),
    )
  },
  play: async ({ canvasElement }) => {
    deleted.mockClear()
    const body = within(canvasElement.ownerDocument.body)
    await body.findByText("Connected")
    await userEvent.click(
      body.getByRole("button", { name: "Bitbucket connector actions" }),
    )
    await userEvent.click(
      await body.findByRole("menuitem", { name: "Remove connector" }),
    )
    const dialog = await body.findByRole("alertdialog")
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Remove connector" }),
    )
    await waitFor(() => expect(deleted).toHaveBeenCalledWith(connectionId))
    await waitFor(() => expect(body.queryByRole("alertdialog")).toBeNull())
  },
})
