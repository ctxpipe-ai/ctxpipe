import { HttpResponse, http } from "msw"
import { expect, within } from "storybook/test"

import { responseGate } from "@/components/ui/skeletonMatchStory"

import type { StoryRouteParams } from "../../../.storybook/decorators/with-story-route"
import preview from "../../../.storybook/preview"
import { ConnectedAppsCard } from "./ConnectedAppsCard"

const meta = preview.meta({
  title: "Components/Auth/Connected Apps Card",
  component: ConnectedAppsCard,
  parameters: {
    queryClient: true,
    layout: "padded",
    // The card reports a load error with `useHyperDxScreenError`, which needs a router.
    storyRoute: {
      pattern: "flat",
      path: "/.auth/account/connected-apps",
    } satisfies StoryRouteParams,
    review: { kind: "component" },
  },
})

const gate = responseGate()

/**
 * Connected apps card, where a user sees and revokes the clients that can reach
 * ctxpipe: the list loaded one app after its skeleton. The test proves that the
 * skeleton row has the box of a loaded row: the same height, and the same
 * position and size for the two action buttons.
 */
export const SkeletonRowMatchesLoadedRow = meta.story({
  tags: ["required"],
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        ({ request }) =>
          new URL(request.url).pathname.endsWith("/api/v1/me/connected-apps"),
        async () => {
          await gate.wait()
          return HttpResponse.json({
            apps: [
              {
                id: "consent_1",
                legacy: false,
                clientId: "client_1",
                clientName: "Example MCP client",
                scopes: ["ctxpipe:read"],
                organizations: [{ id: "org_a", slug: "acme", name: "Acme" }],
                connectedAt: null,
              },
            ],
          })
        },
      ),
    )
  },
  parameters: {
    intent:
      "Catches a connected apps skeleton row whose size or action buttons differ from the loaded row. This causes layout shift. Not for app data or revoke actions.",
  },
  play: async ({ canvasElement }) => {
    // Measure both rows with the same fonts.
    await document.fonts.ready
    const rect = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect()
      return { x, y, width, height }
    }
    // Trimmed text gives fractional sizes, so a rounded pixel can flip. Two
    // boxes match when each edge is less than 1 px apart.
    const expectSameBox = (
      actual: ReturnType<typeof rect>,
      expected: ReturnType<typeof rect>,
    ) => {
      for (const key of ["x", "y", "width", "height"] as const)
        expect(Math.abs(actual[key] - expected[key])).toBeLessThan(1)
    }
    const skeletonRow = canvasElement.querySelector("div[aria-hidden] > div")
    if (!skeletonRow) throw new Error("No skeleton row")
    const skeletonActions = skeletonRow.lastElementChild
    if (!skeletonActions) throw new Error("The skeleton row has no actions")
    const skeleton = {
      row: rect(skeletonRow),
      actions: [...skeletonActions.children].map(rect),
    }
    expect(skeleton.actions).toHaveLength(2)

    await gate.release()
    const loadedRow = (await within(canvasElement).findAllByRole("listitem"))[0]
    await document.fonts.ready
    const loaded = {
      row: rect(loadedRow),
      actions: within(loadedRow).getAllByRole("button").map(rect),
    }
    expect(loaded.actions).toHaveLength(2)
    expectSameBox(skeleton.row, loaded.row)
    skeleton.actions.forEach((action, index) => {
      const loadedAction = loaded.actions[index]
      if (!loadedAction) throw new Error("The loaded row has fewer actions")
      expectSameBox(action, loadedAction)
    })
  },
})
