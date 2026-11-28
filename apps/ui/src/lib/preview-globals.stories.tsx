import { QueryClientContext } from "@tanstack/react-query"
import { useContext } from "react"
import { expect } from "storybook/test"

import preview from "../../.storybook/preview"

// The globals of the preview (.storybook/preview.tsx) add no mock, add
// nothing to the DOM and change no behavior that a story sees (the storybook
// skill, "No globals"). Each global decorator is a no-op until the story file
// sets its parameter. scripts/ci/check-storybook-globals.mjs reads the
// source; this play proves the result in the real browser.

function QueryClientProbe() {
  const queryClient = useContext(QueryClientContext) ? "yes" : "no"
  return <p data-query-client={queryClient}>A story with no opt-in.</p>
}

const meta = preview.meta({
  title: "Testing/Preview globals",
  render: () => <QueryClientProbe />,
  parameters: {
    review: { kind: "component" },
    visual: {
      skip: "Behavior test: it ends on a test fixture, which the product does not render.",
    },
  },
})

/**
 * Test fixture that proves the globals of the preview add nothing: one line of
 * text, with no wrapper, no Query client and no mock.
 */
export const NoOptIn = meta.story({
  play: async ({ canvasElement, msw }) => {
    // The story element is the only child of the root: no global wrapper.
    await expect(canvasElement.children).toHaveLength(1)
    const probe = canvasElement.firstElementChild
    await expect(probe?.tagName).toBe("P")
    await expect(probe).toHaveAttribute("data-query-client", "no")
    // The worker has no handler of its own.
    await expect(msw.listHandlers()).toEqual([])
  },
})

/**
 * Test fixture that proves the opt-in of the Query client: one line of text,
 * and the story file sets parameters.queryClient.
 */
export const QueryClientOptIn = meta.story({
  parameters: {
    queryClient: true,
  },
  play: async ({ canvasElement }) => {
    await expect(canvasElement.firstElementChild).toHaveAttribute(
      "data-query-client",
      "yes",
    )
  },
})
