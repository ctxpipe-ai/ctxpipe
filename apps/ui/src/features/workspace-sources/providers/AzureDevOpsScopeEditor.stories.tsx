import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import {
  AZURE_DEVOPS_STORY_PROJECTS,
  azureDevOpsOrganizationsHandler,
  azureDevOpsPath,
  azureDevOpsProjectsHandler,
} from "@/mocks/azure-devops-handlers"
import { signedInHandlers } from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { AzureDevOpsScopeEditor } from "./azure-devops"

const [storefront, mobileApp] = AZURE_DEVOPS_STORY_PROJECTS
/** The project had this name when it was selected, so its folder has it. */
const savedStorefront = {
  id: storefront?.id ?? "",
  name: "Web shop",
  include: ["work-items"],
}
const savedScope = { organization: "acme", projects: [savedStorefront] }

const meta = preview.meta({
  title: "Components/WorkspaceSources/AzureDevOpsScopeEditor",
  component: AzureDevOpsScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(
      ...signedInHandlers,
      azureDevOpsOrganizationsHandler(),
      azureDevOpsProjectsHandler(),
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
    provider: "azure-devops",
    connectionId: "con_azure1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * Azure DevOps scope editor, where the user chooses the projects of a
 * Workspace source: one project had only its work items before, and the user
 * ticked a second one, which starts with its work items and its wiki.
 */
export const SelectProjects = meta.story({
  args: { initialScope: savedScope },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "Mobile app" }),
    )
    // A selected project keeps its name: a new one would move its folder.
    await expect(args.onChange).toHaveBeenLastCalledWith({
      organization: "acme",
      projects: [
        savedStorefront,
        { ...mobileApp, include: ["work-items", "wiki"] },
      ],
    })
  },
})

/**
 * Azure DevOps scope editor after the user cleared both kinds of content of a
 * selected project: an error tells the user to select work items, the wiki, or
 * both, and the source cannot be saved.
 */
export const NoContentSelected = meta.story({
  args: { initialScope: savedScope },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "Work items of Storefront" }),
    )
    await waitFor(() =>
      expect(
        canvas.getByText(/or both for each selected project/),
      ).toBeVisible(),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith(null)
  },
})

/**
 * Azure DevOps scope editor after the user changed the organization of the
 * source: the projects of the first organization are cleared, and the new
 * organization has no project that the account can open.
 */
export const OrganizationWithoutProjects = meta.story({
  args: { initialScope: savedScope },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("button", { name: /Organization/ }),
    )
    await userEvent.click(
      await canvas.findByRole("option", { name: "acme-labs" }),
    )
    await waitFor(() =>
      expect(
        canvas.getByText(/cannot open a project of this organization/),
      ).toBeVisible(),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith(null)
  },
})

/**
 * Azure DevOps scope editor right after the user connected a Microsoft
 * account that is in no organization of its company: a warning tells whom
 * to ask.
 */
export const NoOrganizations = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(azureDevOpsOrganizationsHandler([]))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        canvas.getByText("No Azure DevOps organizations found"),
      ).toBeVisible(),
    )
  },
})

/**
 * Azure DevOps scope editor for an account with one organization, which the
 * editor selects itself: the account cannot open that organization, so an
 * error tells the cause and what to do.
 */
export const OrganizationRefused = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      azureDevOpsOrganizationsHandler(["acme"]),
      http.get(azureDevOpsPath("/projects"), () =>
        HttpResponse.json(
          {
            error:
              "The connected account cannot open the organization acme. Ask an administrator of the organization to add the account, or connect an account of its Microsoft Entra tenant.",
          },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        canvas.getByText(/cannot open the organization acme/),
      ).toBeVisible(),
    )
  },
})

/**
 * Azure DevOps scope editor, where the user chooses the projects of a
 * Workspace source: the project list of the organization still loads.
 */
export const Loading = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      azureDevOpsOrganizationsHandler(["acme"]),
      http.get(azureDevOpsPath("/projects"), async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await expect(
      await canvas.findByText("Loading Azure DevOps projects"),
    ).toBeInTheDocument()
  },
})
