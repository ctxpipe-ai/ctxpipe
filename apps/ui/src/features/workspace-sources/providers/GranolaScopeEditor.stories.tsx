import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { granolaFoldersHandler } from "@/mocks/granola-handlers"
import { signedInHandlers } from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { GranolaScopeEditor } from "./granola"

const foldersPath = ({ request }: { request: Request }) =>
  new URL(request.url).pathname.endsWith("/api/v1/connectors/granola/folders")

const meta = preview.meta({
  title: "Components/WorkspaceSources/GranolaScopeEditor",
  component: GranolaScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, granolaFoldersHandler)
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
    provider: "granola",
    connectionId: "con_granola1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * Granola scope editor in the Add source dialog, where the user picks the
 * folders whose meeting summaries a Workspace source syncs: from an empty
 * selection, the user ticks Product decisions, and its subfolder Weekly comes
 * with it. The warning says who can then read the summaries.
 */
export const SelectFolders = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Select at least one folder.")).toBeVisible(),
    )
    await expect(
      canvas.getByText(/Everyone who can read this Workspace/),
    ).toBeVisible()
    await expect(canvas.queryByRole("checkbox", { name: /all/i })).toBeNull()
    await expect(args.onChange).not.toHaveBeenCalled()
    const weekly = await canvas.findByRole("checkbox", {
      name: "Product decisions / Weekly",
    })
    await userEvent.click(weekly)
    await expect(args.onChange).toHaveBeenLastCalledWith({
      folders: ["fol_Weekly00000000"],
    })
    // The parent takes its subfolder along, so the source lists only one.
    await userEvent.click(
      canvas.getByRole("checkbox", { name: "Product decisions" }),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith({
      folders: ["fol_Product0000000"],
    })
    await expect(weekly).toBeChecked()
    await expect(weekly).toBeDisabled()
  },
})

/**
 * Granola scope editor in the Edit source dialog, with a filter: the saved
 * scope has a folder that the key can no longer read, which shows by its id
 * and stays in the filtered list, so that the user can clear it.
 */
export const LostFolderCanBeCleared = meta.story({
  args: {
    initialScope: { folders: ["fol_Gone0000000000", "fol_Hiring00000000"] },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    const gone = await canvas.findByRole("checkbox", {
      name: "fol_Gone0000000000",
    })
    await userEvent.type(canvas.getByRole("searchbox"), "hir")
    await expect(
      canvas.queryByRole("checkbox", { name: "Product decisions" }),
    ).toBeNull()
    await expect(gone).toBeChecked()
    await userEvent.click(gone)
    await expect(args.onChange).toHaveBeenLastCalledWith({
      folders: ["fol_Hiring00000000"],
    })
    // A cleared selection is not a scope, so the dialog cannot save.
    const hiring = canvas.getByRole("checkbox", { name: "Hiring" })
    await userEvent.click(hiring)
    await expect(args.onChange).toHaveBeenLastCalledWith(null)
    await userEvent.click(hiring)
  },
})

/**
 * Granola scope editor for a workspace with no folders yet: the list says what
 * the admin can do in Granola.
 */
export const NoFolders = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(http.get(foldersPath, () => HttpResponse.json({ items: [] })))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/can read no folders/)).toBeVisible(),
    )
  },
})

/**
 * Granola scope editor, where the user picks the folders of a Workspace
 * source: the folder list still loads.
 */
export const Loading = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Loading Granola folders")).toBeInTheDocument(),
    )
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(foldersPath, async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
    )
  },
})

/**
 * Granola scope editor, where the user picks the folders of a Workspace
 * source: Granola refuses the API key, so an error asks the user to
 * reconnect Granola.
 */
export const LoadError = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/Reconnect Granola/)).toBeVisible(),
    )
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(foldersPath, () =>
        HttpResponse.json(
          {
            error:
              "Granola does not accept the API key of this connection. Reconnect Granola.",
          },
          { status: 400 },
        ),
      ),
    )
  },
})
