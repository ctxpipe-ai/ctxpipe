import { expect, userEvent, within } from "storybook/test"

import preview from "../../../.storybook/preview"
import { Button } from "./Button"
import { Tab, TabList, TabPanel, Tabs } from "./Tabs"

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
 * Workspace: Select GitHub, Create on GitHub and Paste URL in one track, with
 * a default house button beside it. The user changes from Select GitHub to
 * Paste URL, and the highlight moves to that tab. The play checks that the
 * track is as high as the button and that a tab label sits as far from the
 * track edge as the button label from the button edge.
 */
export const Segmented = meta.story({
  render: () => (
    <Tabs defaultSelectedKey="select" className="w-[34rem]">
      <div className="flex items-center gap-2">
        <TabList aria-label="How to choose the repository">
          <Tab id="select">Select GitHub</Tab>
          <Tab id="create">Create on GitHub</Tab>
          <Tab id="paste">Paste URL</Tab>
        </TabList>
        <Button variant="secondary">Refresh</Button>
      </div>
      <TabPanel id="select" className="p-0 text-muted-foreground">
        Choose a repository from a GitHub connection.
      </TabPanel>
      <TabPanel id="create" className="p-0 text-muted-foreground">
        Make a new repository on GitHub.
      </TabPanel>
      <TabPanel id="paste" className="p-0 text-muted-foreground">
        Paste the URL of a Git repository.
      </TabPanel>
    </Tabs>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const track = canvas.getByRole("tablist")
    const button = canvas.getByRole("button", { name: "Refresh" })
    const select = canvas.getByRole("tab", { name: "Select GitHub" })
    await document.fonts.ready
    expect(track.getBoundingClientRect().height).toBe(36)
    expect(button.getBoundingClientRect().height).toBe(36)
    expect(labelInset(select, track)).toBeCloseTo(labelInset(button, button), 0)
    const paste = canvas.getByRole("tab", { name: "Paste URL" })
    await userEvent.click(paste)
    await expect(paste).toHaveAttribute("aria-selected", "true")
    await expect(
      canvas.getByText("Paste the URL of a Git repository."),
    ).toBeVisible()
  },
})
