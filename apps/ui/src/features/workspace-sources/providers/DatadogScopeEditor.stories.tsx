import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import {
  datadogCatalogHandler,
  datadogStoryCatalog,
} from "@/mocks/datadog-handlers"
import { signedInHandlers } from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { DatadogScopeEditor } from "./datadog"

const catalogPath = ({ request }: { request: Request }) =>
  new URL(request.url).pathname.endsWith("/api/v1/connectors/datadog/catalog")

const meta = preview.meta({
  title: "Components/WorkspaceSources/DatadogScopeEditor",
  component: DatadogScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, datadogCatalogHandler())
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
    provider: "datadog",
    connectionId: "con_datadog1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * Datadog scope editor, where the user picks the teams, services, and
 * notebooks of a Workspace source: nothing is picked at first, then the user
 * picks one of each.
 */
export const SelectTeamServiceAndNotebook = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        canvas.getByText("Select at least one team, service, or notebook."),
      ).toBeVisible(),
    )
    await expect(args.onChange).not.toHaveBeenCalled()
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "payments" }),
    )
    await userEvent.click(canvas.getByRole("checkbox", { name: "web-store" }))
    await userEvent.click(
      canvas.getByRole("checkbox", { name: "Ledger failover steps" }),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith({
      teams: ["payments"],
      services: ["web-store"],
      notebooks: [5130442],
    })
  },
})

/**
 * Datadog scope editor in the Add source dialog, for an account with more
 * services: the user filters for ledger, and the selected team stays in the
 * list. A note tells how to add a name that the list does not have.
 */
export const FilterKeepsTheSelection = meta.story({
  args: { label: "Payments", initialScope: { teams: ["payments"] } },
  beforeEach: ({ msw }) => {
    msw.use(
      datadogCatalogHandler({
        ...datadogStoryCatalog,
        services: ["checkout-api", "ledger", "search-indexer", "web-store"],
      }),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByRole("checkbox", { name: "web-store" })
    await userEvent.type(
      canvas.getByRole("searchbox", {
        name: "Filter Datadog teams, services, and notebooks for Payments",
      }),
      "ledger",
    )
    await expect(
      canvas.queryByRole("checkbox", { name: "web-store" }),
    ).toBeNull()
    await expect(canvas.getByRole("checkbox", { name: "ledger" })).toBeVisible()
    await expect(
      canvas.getByRole("checkbox", { name: "payments" }),
    ).toBeChecked()
    await expect(
      canvas.getByText(/add other names in the source file/),
    ).toBeVisible()
  },
})

/**
 * Datadog scope editor, where the user picks the teams, services, and
 * notebooks of a Workspace source: Datadog no longer lists two selected
 * notebooks. The user cleared one, and the other one shows by its id.
 */
export const RemovedItemCanBeCleared = meta.story({
  args: { initialScope: { notebooks: [3307115, 3307122] } },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    const old = await canvas.findByRole("checkbox", {
      name: "Notebook 3307115",
    })
    await expect(old).toBeChecked()
    await userEvent.click(old)
    await expect(args.onChange).toHaveBeenLastCalledWith({
      notebooks: [3307122],
    })
    await expect(
      canvas.getByRole("checkbox", { name: "Notebook 3307122" }),
    ).toBeChecked()
  },
})

/**
 * Datadog scope editor, where the user picks the teams, services, and
 * notebooks of a Workspace source: the lists still load.
 */
export const Loading = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await expect(
      await canvas.findByText("Loading Datadog teams, services, and notebooks"),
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
 * Datadog scope editor in the Add source dialog: Datadog refuses the token of
 * the connection, so an error alert in place of the lists tells the user to
 * reconnect Datadog.
 */
export const LoadError = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/Reconnect Datadog/)).toBeVisible(),
    )
    // The error is the one message: no hint asks for a selection.
    await expect(
      canvas.queryByText("Select at least one team, service, or notebook."),
    ).toBeNull()
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(catalogPath, () =>
        HttpResponse.json(
          {
            error:
              "Datadog does not accept the saved token. Reconnect Datadog.",
          },
          { status: 400 },
        ),
      ),
    )
  },
})
