import { expect, within } from "storybook/test"

import preview from "../../../.storybook/preview"
import { DescriptionList } from "./DescriptionList"

const meta = preview.meta({
  title: "Components/DescriptionList",
  component: DescriptionList,
  parameters: {
    layout: "padded",
    review: { kind: "component" },
  },
})

/**
 * Details of a Slack connection on the Connectors page, after the admin
 * opens the connection: the Slack account that the connection reads. The
 * play proves the `pair` space from the label to its value.
 */
export const ConnectionAccount = meta.story({
  args: {
    className: "max-w-xl",
    items: [{ label: "Account", value: "Acme Engineering" }],
  },
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    const canvas = within(canvasElement)
    const label = canvas.getByText("Account")
    const value = canvas.getByText("Acme Engineering")
    const gap =
      value.getBoundingClientRect().top - label.getBoundingClientRect().bottom
    const item = value.parentElement
    if (!item) throw new Error("The value has no item.")
    const pair = Number.parseFloat(getComputedStyle(item).rowGap)
    expect(Math.abs(gap - pair)).toBeLessThanOrEqual(1)
  },
})
