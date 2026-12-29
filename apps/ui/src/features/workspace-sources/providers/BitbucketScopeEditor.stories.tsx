import { HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { bitbucketCatalogHandler } from "@/mocks/bitbucket-handlers"
import { signedInHandlers } from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { BitbucketScopeEditor } from "./bitbucket"

const meta = preview.meta({
  title: "Components/WorkspaceSources/BitbucketScopeEditor",
  component: BitbucketScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, bitbucketCatalogHandler)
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
    provider: "bitbucket",
    connectionId: "con_bitbucket1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * Bitbucket scope editor, where the user picks the repositories of a Workspace
 * source. A repository that was renamed in Bitbucket stays in the list as
 * selected, and the user clears it.
 */
export const SelectRepositories = meta.story({
  args: { initialScope: { repositories: ["acme/old-name"] } },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "acme/web" }),
    )
    const old = canvas.getByRole("checkbox", { name: "acme/old-name" })
    await expect(old).toBeChecked()
    await expect(canvas.getByText(/Open pull requests stay/)).toBeVisible()
    await userEvent.click(old)
    await expect(args.onChange).toHaveBeenLastCalledWith({
      repositories: ["acme/web"],
    })
  },
})

/**
 * Bitbucket scope editor in the Add source dialog: Bitbucket refuses the token of the
 * connection, so an alert in place of the list tells the user to reconnect.
 */
export const LoadError = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname.endsWith(
            "/api/v1/connectors/bitbucket/catalog",
          ),
        () =>
          HttpResponse.json(
            {
              error:
                "Bitbucket does not accept the saved token. Reconnect Bitbucket.",
            },
            { status: 400 },
          ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/Reconnect Bitbucket/)).toBeVisible(),
    )
    await expect(
      canvas.queryByText("Select at least one repository."),
    ).toBeNull()
  },
})
