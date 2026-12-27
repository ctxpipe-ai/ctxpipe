import { SENTRY_SOURCE_MAX_PROJECTS } from "backend/domain/workspace-sources/providers/sentry"
import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import { sentryProjectsHandler } from "@/mocks/sentry-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { SentryScopeEditor } from "./sentry"

const projectsPath = ({ request }: { request: Request }) =>
  new URL(request.url).pathname.endsWith("/api/v1/connectors/sentry/projects")

const meta = preview.meta({
  title: "Components/WorkspaceSources/SentryScopeEditor",
  component: SentryScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, sentryProjectsHandler)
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
    provider: "sentry",
    connectionId: "con_sentry1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * Sentry scope editor in the Add source dialog, where the user picks the
 * projects that a Workspace source syncs: from an empty selection, the user
 * ticks Web App and API.
 */
export const SelectProjects = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Select at least one project.")).toBeVisible(),
    )
    await expect(args.onChange).not.toHaveBeenCalled()
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "Web App" }),
    )
    await userEvent.click(canvas.getByRole("checkbox", { name: "API" }))
    await expect(args.onChange).toHaveBeenLastCalledWith({
      projects: ["web-app", "api"],
    })
  },
})

/**
 * Sentry scope editor in the Add source dialog: Web App is selected, the
 * user filters for check and ticks Checkout, and Web App stays in the
 * list as selected.
 */
export const FilterKeepsTheSelection = meta.story({
  args: { label: "Errors", initialScope: { projects: ["web-app"] } },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByRole("checkbox", { name: "Web App" })).toBeChecked(),
    )
    await userEvent.type(
      canvas.getByRole("searchbox", {
        name: "Filter Sentry projects for Errors",
      }),
      "check",
    )
    await expect(
      canvas.queryByRole("checkbox", { name: "API" }),
    ).not.toBeInTheDocument()
    await userEvent.click(canvas.getByRole("checkbox", { name: "Checkout" }))
    // The filter hides "Web App", but a selected project stays in the list.
    await expect(
      canvas.getByRole("checkbox", { name: "Web App" }),
    ).toBeChecked()
    await expect(args.onChange).toHaveBeenLastCalledWith({
      projects: ["web-app", "checkout"],
    })
  },
})

/**
 * Sentry scope editor in the Edit source dialog: the saved scope has a
 * project that Sentry no longer lists, which shows by its slug, and the
 * user clears it.
 */
export const RemovedProjectCanBeCleared = meta.story({
  args: { initialScope: { projects: ["old-project", "api"] } },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    // A selected slug that Sentry no longer lists shows by its slug.
    const old = await canvas.findByRole("checkbox", { name: "old-project" })
    await expect(old).toBeChecked()
    await userEvent.click(old)
    await expect(args.onChange).toHaveBeenLastCalledWith({
      projects: ["api"],
    })
  },
})

// One more project than a source can hold. Each service has a
// backend, a web and a mobile project, as in a real Sentry organization.
const manyProjects = [
  "Admin console",
  "Analytics",
  "API",
  "Auth",
  "Billing",
  "Docs site",
  "Exports",
  "Gateway",
  "Imports",
  "Media",
  "Notifications",
  "Payments",
  "Scheduler",
  "Search",
  "Web App",
  "Webhooks",
  "Worker",
].flatMap((service) =>
  ["backend", "web", "mobile"].map((project) => {
    const name = `${service} ${project}`
    return { slug: name.toLowerCase().replaceAll(" ", "-"), name }
  }),
)

/**
 * Sentry scope editor in the Add source dialog: 50 projects are selected,
 * the user ticks one more, so an error states the 50-project limit and the
 * dialog cannot save.
 */
export const OverTheProjectLimit = meta.story({
  args: {
    // A full selection: all projects but the first.
    initialScope: {
      projects: manyProjects.slice(1).map((project) => project.slug),
    },
  },
  play: async ({ args, canvasElement }) => {
    await expect(manyProjects).toHaveLength(SENTRY_SOURCE_MAX_PROJECTS + 1)
    const canvas = within(canvasElement.ownerDocument.body)
    const limit = `Select at most ${SENTRY_SOURCE_MAX_PROJECTS} Sentry projects.`
    const first = await canvas.findByRole("checkbox", {
      name: manyProjects[0]?.name,
    })
    await expect(canvas.queryByText(limit)).not.toBeInTheDocument()
    await userEvent.click(first)
    await waitFor(() => expect(canvas.getByText(limit)).toBeVisible())
    // Above the cap, the scope is not ready, so the dialog cannot save.
    await expect(args.onChange).toHaveBeenLastCalledWith(null)
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(projectsPath, () =>
        HttpResponse.json({ items: manyProjects, truncated: false }),
      ),
    )
  },
})

/**
 * Sentry scope editor in the Add source dialog: the Sentry organization has no
 * project, so the editor says what to check.
 */
export const NoProjects = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname.endsWith(
            "/api/v1/connectors/sentry/projects",
          ),
        () => HttpResponse.json({ items: [], truncated: false }),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/No projects found/)).toBeVisible(),
    )
  },
})

/**
 * Sentry scope editor, where the user picks the projects of a Workspace
 * source: the project list still loads.
 */
export const Loading = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Loading Sentry projects")).toBeInTheDocument(),
    )
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(projectsPath, async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
    )
  },
})

/**
 * Sentry scope editor, where the user picks the projects of a Workspace
 * source: Sentry refuses the token, so an error asks the user to
 * reconnect Sentry.
 */
export const LoadError = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/Reconnect Sentry/)).toBeVisible(),
    )
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(projectsPath, () =>
        HttpResponse.json(
          {
            error:
              "Sentry does not accept the token of this connection. Reconnect Sentry.",
          },
          { status: 400 },
        ),
      ),
    )
  },
})
