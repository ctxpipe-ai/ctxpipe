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
 * Details of a Linear connection on the Connectors page, after the admin
 * opens the connection: the account, the Workspace that reads it and the
 * time of the last sync, in two columns. The play proves the `pair` space
 * from each label to its value.
 */
export const ConnectionDetails = meta.story({
  args: {
    className: "grid max-w-xl sm:grid-cols-2",
    items: [
      { label: "Account", value: "Acme Engineering" },
      { label: "Workspace", value: "Platform docs" },
      { label: "Last sync", value: "Today at 11:42" },
    ],
  },
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    const canvas = within(canvasElement)
    const label = canvas.getByText("Account")
    const value = canvas.getByText("Acme Engineering")
    const gap =
      value.getBoundingClientRect().top - label.getBoundingClientRect().bottom
    expect(Math.abs(gap - 10)).toBeLessThanOrEqual(1)
  },
})
