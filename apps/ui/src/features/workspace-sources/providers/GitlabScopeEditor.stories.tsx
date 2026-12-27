import { HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { gitlabCatalogHandler } from "@/mocks/gitlab-handlers"
import { signedInHandlers } from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { GitlabScopeEditor } from "./gitlab"

const meta = preview.meta({
  title: "Components/WorkspaceSources/GitlabScopeEditor",
  component: GitlabScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, gitlabCatalogHandler)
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
    provider: "gitlab",
    connectionId: "con_gitlab1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * GitLab scope editor, where the user picks the projects and groups of a
 * Workspace source: the user picks a project of a subgroup and the group.
 */
export const SelectProjectsAndGroups = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        canvas.getByText("Select at least one project or group."),
      ).toBeVisible(),
    )
    await expect(canvas.getByText(/Confidential issues/)).toBeVisible()
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "acme/platform/api" }),
    )
    await userEvent.click(
      canvas.getByRole("checkbox", { name: "acme/platform" }),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith({
      projects: ["acme/platform/api"],
      groups: ["acme/platform"],
    })
  },
})

/**
 * GitLab scope editor with a project that was renamed in GitLab: its old path
 * stays in the list as selected, and the user can clear it.
 */
export const RenamedProject = meta.story({
  args: { initialScope: { projects: ["acme/old-name", "acme/web"] } },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    const old = await canvas.findByRole("checkbox", { name: "acme/old-name" })
    await expect(old).toBeChecked()
    await userEvent.click(old)
    await expect(args.onChange).toHaveBeenLastCalledWith({
      projects: ["acme/web"],
    })
  },
})

/**
 * GitLab scope editor in the Add source dialog: GitLab refuses the token of the
 * connection, so an alert in place of the list tells the user to reconnect.
 */
export const LoadError = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname.endsWith(
            "/api/v1/connectors/gitlab/catalog",
          ),
        () =>
          HttpResponse.json(
            {
              error:
                "GitLab does not accept the saved token. Reconnect GitLab.",
            },
            { status: 400 },
          ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/Reconnect GitLab/)).toBeVisible(),
    )
    await expect(
      canvas.queryByText("Select at least one project or group."),
    ).toBeNull()
  },
})
