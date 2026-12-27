import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import { incidentIoSeveritiesHandler } from "@/mocks/incident-io-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { IncidentIoScopeEditor } from "./incident-io"

const severitiesPath = ({ request }: { request: Request }) =>
  new URL(request.url).pathname.endsWith(
    "/api/v1/connectors/incident-io/severities",
  )

const meta = preview.meta({
  title: "Components/WorkspaceSources/IncidentIoScopeEditor",
  component: IncidentIoScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, incidentIoSeveritiesHandler)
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
    provider: "incident-io",
    connectionId: "con_incident_io1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * incident.io scope editor in the Add source dialog, where the user picks the
 * severities whose incidents a Workspace source syncs: from an empty
 * selection, the user ticks Critical and Major.
 */
export const SelectSeverities = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("Select at least one severity.")).toBeVisible(),
    )
    await expect(args.onChange).not.toHaveBeenCalled()
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "Critical" }),
    )
    await userEvent.click(canvas.getByRole("checkbox", { name: "Major" }))
    await expect(args.onChange).toHaveBeenLastCalledWith({
      severities: ["01SEVCRITICAL", "01SEVMAJOR"],
    })
  },
})

/**
 * incident.io scope editor in the Edit source dialog: the saved scope has a
 * severity that incident.io no longer lists, which shows by its id, and the
 * user clears it.
 */
export const RemovedSeverityCanBeCleared = meta.story({
  args: { initialScope: { severities: ["01SEVOLD", "01SEVMINOR"] } },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    const old = await canvas.findByRole("checkbox", { name: "01SEVOLD" })
    await expect(old).toBeChecked()
    await userEvent.click(old)
    await expect(args.onChange).toHaveBeenLastCalledWith({
      severities: ["01SEVMINOR"],
    })
    // A cleared selection is not a scope, so the dialog cannot save.
    await userEvent.click(canvas.getByRole("checkbox", { name: "Minor" }))
    await expect(args.onChange).toHaveBeenLastCalledWith(null)
    await userEvent.click(canvas.getByRole("checkbox", { name: "Minor" }))
  },
})

/**
 * incident.io scope editor, where the user picks the severities of a Workspace
 * source: the severity list still loads.
 */
export const Loading = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        canvas.getByText("Loading incident.io severities"),
      ).toBeInTheDocument(),
    )
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(severitiesPath, async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
    )
  },
})

/**
 * incident.io scope editor, where the user picks the severities of a Workspace
 * source: incident.io refuses the API key, so an error asks the user to
 * reconnect incident.io.
 */
export const LoadError = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/Reconnect incident\.io/)).toBeVisible(),
    )
  },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(severitiesPath, () =>
        HttpResponse.json(
          {
            error:
              "incident.io does not accept the API key of this connection. Reconnect incident.io.",
          },
          { status: 400 },
        ),
      ),
    )
  },
})
