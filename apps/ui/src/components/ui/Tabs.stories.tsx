import { expect, userEvent, waitFor, within } from "storybook/test"

import preview from "../../../.storybook/preview"
import { Tab, TabList, Tabs } from "./Tabs"

const meta = preview.meta({
  title: "Components/Tabs",
  component: Tabs,
  parameters: {
    layout: "centered",
    review: { kind: "component" },
  },
})

/** The distance from the left edge of `box` to the first text in `element`. */
function labelInset(element: HTMLElement, box: HTMLElement) {
  const text = [...element.childNodes].find(
    (node) => node.nodeType === Node.TEXT_NODE,
  )
  if (!text) throw new Error("The element has no text")
  const range = document.createRange()
  range.selectNodeContents(text)
  return range.getBoundingClientRect().left - box.getBoundingClientRect().left
}

/**
 * Segmented control of the house tabs, as in the repository picker of a new
 * Workspace: Select GitHub, Create on GitHub and Paste URL in one track. The
 * user changes from Select GitHub to Paste URL, and the highlight moves to that
 * tab. The play checks that the track is a tab high plus the 4px track padding
 * and the 1px track border on each side, and that a tab label sits as far from
 * the tab edge as a button label from the button edge.
 */
export const Segmented = meta.story({
  render: () => (
    <Tabs defaultSelectedKey="select">
      <TabList aria-label="How to choose the repository">
        <Tab id="select">Select GitHub</Tab>
        <Tab id="create">Create on GitHub</Tab>
        <Tab id="paste">Paste URL</Tab>
      </TabList>
    </Tabs>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByRole("tab", { name: "Select GitHub" })
    await document.fonts.ready
    const track = canvas.getByRole("tablist")
    const tab = canvas.getByRole("tab", { name: "Select GitHub" })
    // A tab is a default button box: a 20px line and 7px block padding.
    await waitFor(() => expect(tab.getBoundingClientRect().height).toBe(34))
    // The tab, the 4px track padding and the 1px track border on each side.
    expect(track.getBoundingClientRect().height).toBe(44)
    // The 12px inline padding of a button, the 4px track padding and the 1px
    // track border.
    expect(labelInset(tab, tab)).toBeCloseTo(12, 0)
    expect(labelInset(tab, track)).toBeCloseTo(17, 0)
    await userEvent.click(canvas.getByRole("tab", { name: "Paste URL" }))
    await waitFor(() =>
      expect(canvas.getByRole("tab", { name: "Paste URL" })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    )
  },
})
