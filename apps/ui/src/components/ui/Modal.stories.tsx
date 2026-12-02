import { useState } from "react"
import { Heading } from "react-aria-components"
import { expect, userEvent, within } from "storybook/test"

import preview from "../../../.storybook/preview"
import { Button } from "./Button"
import { Dialog } from "./Dialog"
import { Modal } from "./Modal"

/**
 * A modal dialog over a tall page. Close also makes the page taller, as Home
 * does when a block opens behind a closing dialog, so the overlay gets a new
 * height in the same render.
 */
function PageGrowsOnClose() {
  const [isOpen, setOpen] = useState(true)
  const [grown, setGrown] = useState(false)
  return (
    <div style={{ height: grown ? 3000 : 2000 }}>
      <Modal isOpen={isOpen} onOpenChange={setOpen}>
        <Dialog>
          <Heading slot="title">Page grows</Heading>
          <Button
            onPress={() => {
              setGrown(true)
              setOpen(false)
            }}
          >
            Close
          </Button>
        </Dialog>
      </Modal>
    </div>
  )
}

const meta = preview.meta({
  title: "Components/Modal",
  component: PageGrowsOnClose,
})

/**
 * Modal dialog over a tall test page: the user closed it right after it opened,
 * and the page grew. The modal left the page in the render of the close.
 * An exit animation kept the modal until the browser drew its frames, and on a
 * busy CI runner that took more than 1 second (CTX-1931).
 */
export const LeavesAtOnceOnClose = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends on an empty test page after the modal closes.",
    },
    review: {
      kind: "component",
    },
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    const dialog = await body.findByRole("dialog", { name: "Page grows" })
    // Close at once, while the enter animation can still run. This play does
    // not use waitFor, as an exception to the "Play timing" rule of the
    // Storybook skill: a waitFor waits out an exit and hides the bug. The
    // modal must be gone in the render of the close, not after frames.
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }))
    await expect(
      body.queryByRole("dialog", { name: "Page grows" }),
    ).not.toBeInTheDocument()
  },
})
