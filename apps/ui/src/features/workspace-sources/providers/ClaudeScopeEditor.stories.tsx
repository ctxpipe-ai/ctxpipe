import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import {
  CLAUDE_STORY_ORGANIZATION,
  claudeCatalogHandler,
  claudeStoryCatalog,
} from "@/mocks/claude-handlers"
import { signedInHandlers } from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { ClaudeScopeEditor } from "./claude"

const SECOND_ORGANIZATION = "b7c8d9e0-f1a2-4b3c-8d4e-5f6a7b8c9d0e"

const catalogPath = ({ request }: { request: Request }) =>
  new URL(request.url).pathname.endsWith("/api/v1/connectors/claude/catalog")

const meta = preview.meta({
  title: "Components/WorkspaceSources/ClaudeScopeEditor",
  component: ClaudeScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, claudeCatalogHandler())
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: {
      pattern: "orgIndex",
      orgSlug: "acme",
    } satisfies StoryRouteParams,
  },
  args: {
    orgSlug: "acme",
    provider: "claude",
    connectionId: "con_claude1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * Claude scope editor for a key of one organization: nothing is selected at
 * first, then the user selects two shared artifacts.
 */
export const SelectArtifacts = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Select at least one artifact.")).toBeVisible(),
    )
    await expect(args.onChange).not.toHaveBeenCalled()
    for (const name of ["Checkout design options", "Ledger failover runbook"])
      await userEvent.click(await canvas.findByRole("checkbox", { name }))
    await expect(args.onChange).toHaveBeenLastCalledWith({
      organization: CLAUDE_STORY_ORGANIZATION,
      artifacts: ["cart_01Checkout", "cart_01Ledger"],
    })
  },
})

/**
 * Claude scope editor where the user changes a list to all shared artifacts,
 * so the list goes away and new artifacts will sync too.
 */
export const AllArtifacts = meta.story({
  args: {
    initialScope: {
      organization: CLAUDE_STORY_ORGANIZATION,
      artifacts: ["cart_01Ledger"],
    },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        canvas.getByRole("checkbox", { name: "Ledger failover runbook" }),
      ).toBeChecked(),
    )
    await userEvent.click(
      canvas.getByRole("radio", { name: /All artifacts shared/ }),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith({
      organization: CLAUDE_STORY_ORGANIZATION,
    })
    await expect(canvas.queryByRole("checkbox")).toBeNull()
  },
})

/**
 * Claude scope editor for a large account, whose list comes in parts: the
 * first part has no shared artifact, and the next one has two organizations.
 * The user selects one by its ID before the artifacts show.
 */
export const TwoOrganizations = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      claudeCatalogHandler(
        {
          organizations: [{ id: CLAUDE_STORY_ORGANIZATION, artifacts: [] }],
          next: "part-2",
        },
        {
          organizations: [
            ...claudeStoryCatalog.organizations,
            {
              id: SECOND_ORGANIZATION,
              artifacts: [{ id: "cart_02Brand", name: "Brand guide" }],
            },
          ],
          next: "part-3",
        },
      ),
    )
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByText("No shared artifact in the first part of the list.")
    await userEvent.click(
      canvas.getByRole("button", { name: "Show more artifacts" }),
    )
    await canvas.findByRole("button", { name: /Claude organization/ })
    await expect(canvas.queryByRole("checkbox")).toBeNull()
    await userEvent.click(
      canvas.getByRole("button", { name: /Claude organization/ }),
    )
    await userEvent.click(
      await canvas.findByRole("option", { name: SECOND_ORGANIZATION }),
    )
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "Brand guide" }),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith({
      organization: SECOND_ORGANIZATION,
      artifacts: ["cart_02Brand"],
    })
  },
})

/**
 * Claude scope editor for a source with two artifacts that are not shared any
 * more, while the user filters for checkout. The user cleared one, and the
 * other one shows by its ID.
 */
export const RemovedArtifactCanBeCleared = meta.story({
  args: {
    label: "Payments",
    initialScope: {
      organization: CLAUDE_STORY_ORGANIZATION,
      artifacts: ["cart_01Gone", "cart_01Old"],
    },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByRole("checkbox", {
      name: "Search latency investigation",
    })
    await userEvent.type(
      canvas.getByRole("searchbox", {
        name: "Filter Claude artifacts for Payments",
      }),
      "checkout",
    )
    await expect(
      canvas.queryByRole("checkbox", { name: "Search latency investigation" }),
    ).toBeNull()
    const gone = canvas.getByRole("checkbox", { name: /^cart_01Gone/ })
    await expect(gone).toBeChecked()
    await userEvent.click(gone)
    await expect(args.onChange).toHaveBeenLastCalledWith({
      organization: CLAUDE_STORY_ORGANIZATION,
      artifacts: ["cart_01Old"],
    })
    await expect(
      canvas.getByRole("checkbox", { name: /^cart_01Old/ }),
    ).toBeChecked()
  },
})

/**
 * Claude scope editor for an account where no artifact is shared with the
 * whole organization: a message tells what to do in Claude.
 */
export const NothingShared = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(claudeCatalogHandler({ organizations: [], next: null }))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        canvas.getByText(/No artifact is shared with a whole organization/),
      ).toBeVisible(),
    )
  },
})

/** Claude scope editor while the list of artifacts loads. */
export const Loading = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await expect(
      await canvas.findByText("Loading Claude artifacts"),
    ).toBeInTheDocument()
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(catalogPath, async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
    )
  },
})

/**
 * Claude scope editor for a connection whose key Claude refuses: an error in
 * place of the list tells the user to reconnect Claude.
 */
export const LoadError = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/Reconnect Claude/)).toBeVisible(),
    )
    await expect(canvas.queryByRole("radio")).toBeNull()
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(catalogPath, () =>
        HttpResponse.json(
          { error: "Claude does not accept the saved key. Reconnect Claude." },
          { status: 400 },
        ),
      ),
    )
  },
})
