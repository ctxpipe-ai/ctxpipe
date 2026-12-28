import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import { jiraCatalogHandler } from "@/mocks/jira-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { JiraScopeEditor } from "./jira"

const catalogPath = ({ request }: { request: Request }) =>
  new URL(request.url).pathname.endsWith("/api/v1/connectors/jira/catalog")

const meta = preview.meta({
  title: "Components/WorkspaceSources/JiraScopeEditor",
  component: JiraScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, jiraCatalogHandler)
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
    provider: "jira",
    connectionId: "con_jira1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * Jira scope editor, where the user picks the projects of a Workspace source:
 * one project is picked, and the user opened Custom fields and picked one.
 */
export const SelectProjectsAndFields = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Select at least one project.")).toBeVisible(),
    )
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "Engineering (ENG)" }),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith({ projects: ["ENG"] })
    await userEvent.click(
      canvas.getByRole("button", { name: "Custom fields (optional)" }),
    )
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "Severity" }),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith({
      projects: ["ENG"],
      customFields: ["customfield_10031"],
    })
  },
})

/**
 * Jira scope editor of a source with a project that Jira no longer lists: the
 * project shows by its key while the user filters.
 */
export const RemovedProjectStaysListed = meta.story({
  args: { initialScope: { projects: ["OLD", "ENG"] } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.type(
      await canvas.findByRole("searchbox", {
        name: "Filter Jira projects for this source",
      }),
      "web",
    )
    const old = await canvas.findByRole("checkbox", { name: "OLD" })
    await expect(old).toBeChecked()
    await expect(
      canvas.queryByRole("checkbox", { name: "Operations (OPS)" }),
    ).toBeNull()
  },
})

/**
 * Jira scope editor of a source with a project that Jira no longer lists: the
 * user clears the project, and it leaves the list.
 */
export const RemovedProjectCanBeCleared = meta.story({
  args: { initialScope: { projects: ["OLD", "ENG"] } },
  parameters: {
    visual: {
      skip: "Behavior test: it ends with the usual list of projects.",
    },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.click(await canvas.findByRole("checkbox", { name: "OLD" }))
    await expect(args.onChange).toHaveBeenLastCalledWith({ projects: ["ENG"] })
    await expect(canvas.queryByRole("checkbox", { name: "OLD" })).toBeNull()
  },
})

/**
 * Jira scope editor right after it opens: the projects of the site still load,
 * so the list shows placeholder rows.
 */
export const Loading = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(catalogPath, async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
    )
  },
  play: async ({ canvasElement }) => {
    await expect(
      await within(canvasElement.ownerDocument.body).findByText(
        "Loading Jira projects",
      ),
    ).toBeInTheDocument()
  },
})

/**
 * Jira scope editor in the Add source dialog: Jira refuses the app of the
 * connection, so an error in place of the list tells the user to install it
 * again.
 */
export const LoadError = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(catalogPath, () =>
        HttpResponse.json(
          {
            error:
              "Jira does not accept the ctxpipe app of this connection any more. Install the app again from the Connectors page.",
          },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/Install the app again/)).toBeVisible(),
    )
    await expect(canvas.queryByText("Select at least one project.")).toBeNull()
  },
})
