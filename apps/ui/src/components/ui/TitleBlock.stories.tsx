import { expect, within } from "storybook/test"

import preview from "../../../.storybook/preview"
import { Button } from "./Button"
import { TitleBlock } from "./TitleBlock"

const meta = preview.meta({
  title: "Components/TitleBlock",
  component: TitleBlock,
  parameters: {
    layout: "padded",
    review: { kind: "component" },
  },
})

/**
 * The space from the baseline of the title to the cap height of the text is
 * the `pair` gap of the block alone, with no half-leading.
 */
async function expectPairGap(canvasElement: HTMLElement, title: string) {
  await document.fonts.ready
  const canvas = within(canvasElement)
  const heading = canvas.getByRole("heading", { name: title })
  const description = heading.nextElementSibling
  if (!description) throw new Error("The title has no description.")
  const gap =
    description.getBoundingClientRect().top -
    heading.getBoundingClientRect().bottom
  const block = description.parentElement
  if (!block) throw new Error("The description has no block.")
  const pair = Number.parseFloat(getComputedStyle(block).rowGap)
  expect(Math.abs(gap - pair)).toBeLessThanOrEqual(1)
}

/**
 * Header of the Connectors page, where an admin adds the tools of the org:
 * the page title, one sentence about the page, and the Add connection
 * button on the right. The play proves the `pair` space below the title.
 */
export const PageHeader = meta.story({
  args: {
    size: "page",
    title: "Connectors",
    description: "Connect your tools and choose what ctxpipe reads from them.",
    actions: <Button variant="primary">Add connection</Button>,
  },
  play: async ({ canvasElement }) => {
    await expectPairGap(canvasElement, "Connectors")
  },
})

/**
 * Header of the Connected apps card in the account settings: the card title
 * and the sentence that tells the user which apps the card lists. The play
 * proves the `pair` space below the title.
 */
export const SectionHeader = meta.story({
  args: {
    size: "section",
    title: "Connected apps",
    description:
      "Apps that you connected to ctxpipe with OAuth, for example an MCP client. Each app can reach only the organizations you select.",
  },
  play: async ({ canvasElement }) => {
    await expectPairGap(canvasElement, "Connected apps")
  },
})
