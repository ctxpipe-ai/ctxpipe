import { SNYK_SOURCE_MAX_PROJECTS } from "backend/domain/workspace-sources/providers/snyk"
import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import {
  snykOrganizationsHandler,
  snykProjectsHandler,
  snykStoryProjects,
} from "@/mocks/snyk-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { SnykScopeEditor } from "./snyk"

const { web, payments, mobile } = snykStoryProjects
const organizationsPath = ({ request }: { request: Request }) =>
  new URL(request.url).pathname.endsWith(
    "/api/v1/connectors/snyk/organizations",
  )

const meta = preview.meta({
  title: "Components/WorkspaceSources/SnykScopeEditor",
  component: SnykScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(
      ...signedInHandlers,
      snykOrganizationsHandler(),
      snykProjectsHandler(),
    )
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
    provider: "snyk",
    connectionId: "con_snyk1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * Snyk scope editor in the Add source dialog, where the user picks the projects
 * whose accepted risks a Workspace syncs: the user ticks one project of Acme,
 * selects the organization Acme Mobile, and ticks one more. Both stay selected.
 */
export const SelectProjects = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Select at least one project.")).toBeVisible(),
    )
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: web.name }),
    )
    await userEvent.click(
      canvas.getByRole("button", { name: /Snyk organization/ }),
    )
    await userEvent.click(
      await canvas.findByRole("option", { name: "Acme Mobile" }),
    )
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: mobile.name }),
    )
    await expect(canvas.getByRole("checkbox", { name: web.name })).toBeChecked()
    await expect(args.onChange).toHaveBeenLastCalledWith({
      projects: [web, mobile],
    })
  },
})

/**
 * Snyk scope editor in the Edit source dialog: one project is selected, and the
 * user filters for payments. The selected project stays in the list, and the
 * other projects that do not match go away.
 */
export const FilterKeepsTheSelection = meta.story({
  args: { label: "Security", initialScope: { projects: [web] } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByRole("checkbox", { name: payments.name })
    await userEvent.type(
      canvas.getByRole("searchbox", {
        name: "Filter projects",
      }),
      "pom",
    )
    await waitFor(() =>
      expect(
        canvas.queryByRole("checkbox", { name: "acme/payments:Dockerfile" }),
      ).toBeNull(),
    )
    await expect(canvas.getByRole("checkbox", { name: web.name })).toBeChecked()
    await expect(
      canvas.getByRole("checkbox", { name: payments.name }),
    ).toBeVisible()
  },
})

/**
 * Snyk scope editor in the Edit source dialog: the saved scope has a project
 * that Snyk no longer lists. It stays in the list with its saved name and a note,
 * so the user can see it and clear it.
 */
export const RemovedProject = meta.story({
  args: {
    initialScope: {
      projects: [
        {
          ...web,
          id: "0b000000-0000-4000-8000-0000000000ff",
          name: "acme/old:package.json",
        },
        payments,
      ],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    const old = await canvas.findByRole("checkbox", {
      name: "acme/old:package.json Not in Snyk for this token",
    })
    await expect(old).toBeChecked()
    await expect(old).toBeEnabled()
    // The other saved project is in Snyk, so it has no note.
    await expect(
      canvas.getByRole("checkbox", { name: payments.name }),
    ).toBeChecked()
  },
})

const services = [
  "checkout",
  "invoices",
  "ledger",
  "refunds",
  "search",
  "catalog",
  "inventory",
  "shipping",
  "returns",
  "accounts",
  "sessions",
  "notifications",
  "reports",
]
const manifests = [
  "package.json",
  "Dockerfile",
  "infra/main.tf",
  "go.mod",
  "requirements.txt",
  "worker/package.json",
  "admin/package.json",
  "docs/package.json",
]

// One more project than a source can hold.
const manyProjects = Array.from(
  { length: SNYK_SOURCE_MAX_PROJECTS + 1 },
  (_, index) => ({
    ...web,
    id: `0c000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    name: `acme/${services[index % services.length]}:${manifests[Math.floor(index / services.length)]}`,
  }),
)

/**
 * Snyk scope editor in the Add source dialog: 100 projects are selected, and
 * the user ticks one more. An error states the limit, and the dialog cannot save.
 */
export const OverTheProjectLimit = meta.story({
  args: { initialScope: { projects: manyProjects.slice(1) } },
  beforeEach: ({ msw }) => {
    msw.use(snykProjectsHandler(manyProjects))
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    const limit = `Select at most ${SNYK_SOURCE_MAX_PROJECTS} Snyk projects.`
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: manyProjects[0]?.name }),
    )
    await waitFor(() => expect(canvas.getByText(limit)).toBeVisible())
    await expect(args.onChange).toHaveBeenLastCalledWith(null)
  },
})

/**
 * Snyk scope editor, where the user picks the projects of a Workspace source:
 * the token can read an organization that has no project.
 */
export const NoProjects = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(snykProjectsHandler([]))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/No projects found/)).toBeVisible(),
    )
  },
})

/**
 * Snyk scope editor, where the user picks the projects of a Workspace source:
 * the list of projects still loads.
 */
export const Loading = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(organizationsPath, async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Loading Snyk projects")).toBeInTheDocument(),
    )
  },
})

/**
 * Snyk scope editor, where the user picks the projects of a Workspace source:
 * Snyk refuses the saved token, so an error asks the user to reconnect Snyk.
 */
export const LoadError = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(organizationsPath, () =>
        HttpResponse.json(
          {
            error:
              "Snyk does not accept the saved token. Check that the token did not end, that SNYK-EU-01 is the region of your Snyk account, that the organization has the Snyk Enterprise plan, and that the token has the permissions View Organization, View Project, View Project History, and View Ignores. Then reconnect Snyk.",
          },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/Then reconnect Snyk/)).toBeVisible(),
    )
  },
})

/**
 * Snyk scope editor in the Edit source dialog: the token cannot read the
 * organization of a saved project any more. The editor shows the projects of an
 * organization that the token can read, and the user clears the saved one.
 */
export const LostOrganization = meta.story({
  args: {
    initialScope: {
      projects: [
        {
          ...web,
          organization: "0a000000-0000-4000-8000-0000000000ff",
          id: "0b000000-0000-4000-8000-0000000000ff",
          name: "acme-labs/prototype:package.json",
        },
      ],
    },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByRole("checkbox", { name: web.name })
    await userEvent.click(
      canvas.getByRole("checkbox", {
        name: "acme-labs/prototype:package.json Not in Snyk for this token",
      }),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith(null)
  },
})
