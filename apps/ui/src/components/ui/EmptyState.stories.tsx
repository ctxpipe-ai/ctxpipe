import { within } from "storybook/test"

import { expectTokenGap } from "@/lib/token-gap"

import preview from "../../../.storybook/preview"
import { Button } from "./Button"
import { EmptyState } from "./EmptyState"

const meta = preview.meta({
  title: "Components/EmptyState",
  component: EmptyState,
  parameters: {
    layout: "padded",
    review: { kind: "component" },
  },
})

/** The title, the description and the actions are on the relation tokens. */
async function expectRelationGaps(canvasElement: HTMLElement, title: string) {
  await document.fonts.ready
  const canvas = within(canvasElement)
  const heading = canvas.getByRole("heading", { name: title })
  const description = heading.nextElementSibling
  if (!description) throw new Error("The title has no description.")
  expectTokenGap(heading, description, "pair")
  expectTokenGap(description, canvas.getByRole("button"), "related")
}

/**
 * The Connectors page of an org with no connection yet: the state in the
 * center of the page, one sentence about what a connection brings, and the
 * one primary action, Add connection. The play proves the `pair` space below
 * the title and the `related` space above the action.
 */
export const Centered = meta.story({
  args: {
    title: "No connections yet",
    description:
      "Add a connection to bring docs, wikis and repositories into ctxpipe.",
    actions: <Button variant="primary">Add connection</Button>,
  },
  play: async ({ canvasElement }) => {
    await expectRelationGaps(canvasElement, "No connections yet")
  },
})

/**
 * A connector on the Connectors page that no Workspace reads yet: the state
 * starts on the text edge of its card, and Add to a Workspace fills it. The
 * play proves the `pair` and the `related` spaces.
 */
export const Start = meta.story({
  args: {
    align: "start",
    className: "max-w-xl",
    title: "No Workspaces yet",
    description: "Nothing syncs from Slack until you add it to a Workspace.",
    actions: <Button variant="primary">Add to a Workspace</Button>,
  },
  play: async ({ canvasElement }) => {
    await expectRelationGaps(canvasElement, "No Workspaces yet")
  },
})
