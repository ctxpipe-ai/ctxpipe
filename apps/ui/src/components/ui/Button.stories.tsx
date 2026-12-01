import {
  IconChevronDown,
  IconDownload,
  IconExternalLink,
  IconPencil,
  IconPlus,
  IconTrash,
  IconX,
} from "@tabler/icons-react"
import { expect, within } from "storybook/test"

import preview from "../../../.storybook/preview"
import { Button } from "./Button"

const meta = preview.meta({
  title: "Components/Button",
  component: Button,
  parameters: {
    layout: "centered",
    review: { kind: "component" },
  },
})

function heights(canvasElement: HTMLElement) {
  return within(canvasElement)
    .getAllByRole("button")
    .map((button) => button.getBoundingClientRect().height)
}

/**
 * Face gallery of the house button primitive: the five variants side by side
 * at the default size, each with a typical label. Primary, secondary, quiet
 * and outline are page actions; destructive is only for the confirm step of
 * an alert dialog. The play checks that each face is 36px high, the quiet one
 * too.
 */
export const Variants = meta.story({
  render: () => (
    <div className="flex items-center gap-2">
      <Button variant="primary">Save</Button>
      <Button variant="secondary">Reset</Button>
      <Button variant="destructive">Delete</Button>
      <Button variant="quiet">Cancel</Button>
      <Button variant="outline">Disconnect</Button>
    </div>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    for (const height of heights(canvasElement)) expect(height).toBe(36)
  },
})

/**
 * The small size of the house button, as on a notice or a hint: Got it
 * (secondary), Retry (primary) and Dismiss (quiet). The text is 12px, and the
 * play checks that each button is 30px high.
 */
export const Small = meta.story({
  render: () => (
    <div className="flex items-center gap-2">
      <Button variant="secondary" size="sm">
        Got it
      </Button>
      <Button variant="primary" size="sm">
        Retry
      </Button>
      <Button variant="quiet" size="sm">
        Dismiss
      </Button>
    </div>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    for (const height of heights(canvasElement)) expect(height).toBe(30)
  },
})

/**
 * Buttons with an icon before the label: Add connection on the Connectors page
 * at the default size, and Download on a binary file at the small size. The
 * icon is one line high and sits as far from the left edge as from the top.
 */
export const LeadingIcon = meta.story({
  render: () => (
    <div className="flex items-center gap-2">
      <Button variant="primary">
        <IconPlus aria-hidden />
        Add connection
      </Button>
      <Button variant="secondary" size="sm">
        <IconDownload aria-hidden />
        Download
      </Button>
    </div>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    expect(heights(canvasElement)).toEqual([36, 30])
  },
})

/**
 * Buttons with an icon after the label: Open in GitHub at the default size,
 * and the base branch picker of the chat composer (main, with a chevron) at
 * the small size.
 */
export const TrailingIcon = meta.story({
  render: () => (
    <div className="flex items-center gap-2">
      <Button variant="secondary">
        Open in GitHub
        <IconExternalLink aria-hidden />
      </Button>
      <Button variant="quiet" size="sm">
        main
        <IconChevronDown aria-hidden />
      </Button>
    </div>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    expect(heights(canvasElement)).toEqual([36, 30])
  },
})

/**
 * Icon-only buttons with an accessible name, as in the row actions of a
 * Workspace source (Edit, Remove) and the close button of a dialog. The play
 * checks that each one is square: 36px at the default size and 30px at the
 * small size.
 */
export const IconOnly = meta.story({
  render: () => (
    <div className="flex items-center gap-2">
      <Button variant="secondary" aria-label="Edit source">
        <IconPencil aria-hidden />
      </Button>
      <Button variant="quiet" aria-label="Remove source">
        <IconTrash aria-hidden />
      </Button>
      <Button variant="quiet" size="sm" aria-label="Close">
        <IconX aria-hidden />
      </Button>
      <Button variant="primary" size="sm" aria-label="Add Workspace">
        <IconPlus aria-hidden />
      </Button>
    </div>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    const boxes = within(canvasElement)
      .getAllByRole("button")
      .map((button) => button.getBoundingClientRect())
    expect(boxes.map((box) => box.height)).toEqual([36, 36, 30, 30])
    // The padding uses the cap height, so the width can have a fraction.
    for (const box of boxes) expect(box.width).toBeCloseTo(box.height, 1)
    // The icon slot is one line high (20px and 16px). Its padding makes the
    // glyph box 1.6cap of Geist: about 15.9px and 13.6px.
    const glyphs = Array.from(
      canvasElement.querySelectorAll("button > svg"),
    ).map((svg) => {
      const style = getComputedStyle(svg)
      return (
        Number.parseFloat(style.height) -
        2 * Number.parseFloat(style.paddingTop)
      )
    })
    expect(glyphs).toHaveLength(4)
    for (const [index, glyph] of glyphs.entries())
      expect(glyph).toBeCloseTo(index < 2 ? 15.9 : 13.6, 0)
  },
})

/**
 * Disabled buttons of a form that has no change to save yet: Save (primary),
 * Reset (secondary) and Cancel (quiet) are dimmed, and a press does nothing.
 */
export const Disabled = meta.story({
  render: () => (
    <div className="flex items-center gap-2">
      <Button variant="primary" isDisabled>
        Save
      </Button>
      <Button variant="secondary" isDisabled>
        Reset
      </Button>
      <Button variant="quiet" isDisabled>
        Cancel
      </Button>
    </div>
  ),
  play: async ({ canvasElement }) => {
    for (const button of within(canvasElement).getAllByRole("button"))
      await expect(button).toBeDisabled()
  },
})

/**
 * After the user presses Save, the form waits for the request, so the Save
 * button shows its pending spinner. The label stays under the spinner, so
 * the button keeps its width. Cancel beside it stays ready.
 */
export const Pending = meta.story({
  render: () => (
    <div className="flex items-center gap-2">
      <Button variant="quiet">Cancel</Button>
      <Button variant="primary" isPending>
        Save
      </Button>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const save = within(canvasElement).getByRole("button", { name: /Save/ })
    await expect(save).toHaveAttribute("aria-disabled", "true")
    await document.fonts.ready
    expect(heights(canvasElement)).toEqual([36, 36])
  },
})

/**
 * A source group of Workspace settings, with quiet buttons on the edges of
 * its block: Add repositories (with its plus icon) on the start edge below
 * the note, and Close on the end edge. Each button goes out by its own
 * padding, so the glyph and the label line up with the edges of the note
 * text, and only the hover wash goes past them. The play proves both edges.
 */
export const EdgeAligned = meta.story({
  render: () => (
    <div className="flex w-96 flex-col gap-related">
      <p className="type-body text-muted-foreground">
        GitHub repositories that this Workspace reads. Add a repository to sync
        its files.
      </p>
      <div className="flex justify-between">
        <Button variant="quiet" edge="start">
          <IconPlus aria-hidden />
          Add repositories
        </Button>
        <Button variant="quiet" edge="end">
          Close
        </Button>
      </div>
    </div>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    const canvas = within(canvasElement)
    const note = canvas.getByText(/GitHub repositories/).getBoundingClientRect()
    const icon = canvas
      .getByRole("button", { name: "Add repositories" })
      .querySelector("svg")
    if (!icon) throw new Error("Add repositories has no icon.")
    const glyphLeft =
      icon.getBoundingClientRect().left +
      Number.parseFloat(getComputedStyle(icon).paddingLeft)
    expect(Math.abs(glyphLeft - note.left)).toBeLessThanOrEqual(1)
    const label = document.createRange()
    label.selectNodeContents(canvas.getByRole("button", { name: "Close" }))
    const labelRight = label.getBoundingClientRect().right
    expect(Math.abs(labelRight - note.right)).toBeLessThanOrEqual(1)
  },
})
