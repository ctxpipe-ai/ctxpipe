import { expect, userEvent, waitFor, within } from "storybook/test"

import preview from "../../../.storybook/preview"
import { WhatsNewLink } from "./WhatsNewLink"

/** The browser opened the changelog entry of this date before. */
function seenEntry(date: string) {
  window.localStorage.setItem(
    "ctxpipe:userPreferences",
    JSON.stringify({ seenChangelogEntry: date }),
  )
}

const meta = preview.meta({
  title: "App/SideNav/WhatsNewLink",
  component: WhatsNewLink,
  args: { newestEntryDate: "2026-12-07", expanded: true },
  decorators: [
    // The row sits in the Help list of the side navigation, under Docs.
    (Story) => (
      <div className="w-64 bg-zinc-950 py-3 text-zinc-100">
        <ul aria-label="Help">
          <Story />
        </ul>
      </div>
    ),
  ],
  parameters: { review: { kind: "component" } },
})

/**
 * The "What's new" row of the side navigation: the build has a changelog entry
 * that this browser has not opened, so a teal dot shows after the label and
 * its external-link icon.
 */
export const NewEntry = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(
        canvas.getByRole("link", { name: "What's new, new entries" }),
      ).toHaveAttribute("href", "https://docs.ctxpipe.ai/changelog"),
    )
  },
})

/**
 * The "What's new" row on the collapsed icon rail: the build has an entry that
 * this browser has not opened, so the dot sits on the icon.
 */
export const NewEntryCollapsed = meta.story({
  args: { expanded: false },
  parameters: {
    // On a phone the drawer always shows the labels, as in NewEntry.
    visual: { viewports: ["desktop"] },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByRole("link", { name: "What's new, new entries" })
  },
})

/**
 * The "What's new" row: this browser opened an older entry, and the build has
 * a newer one, so the dot shows. The play proves the date comparison.
 */
export const NewerThanSeenEntry = meta.story({
  beforeEach: () => {
    seenEntry("2026-11-30")
  },
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as NewEntry.",
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByRole("link", { name: "What's new, new entries" })
  },
})

/**
 * The "What's new" row with no dot: this browser already opened the newest
 * entry of the build, so the row is a plain link to the changelog.
 */
export const SeenEntry = meta.story({
  beforeEach: () => {
    seenEntry("2026-12-07")
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByRole("link", { name: "What's new" })
  },
})

/**
 * The "What's new" row after a click: the user opened the changelog in a new
 * tab, so the dot goes away, and the browser keeps the date of the entry.
 */
export const OpeningClearsDot = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as SeenEntry.",
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const link = await canvas.findByRole("link", {
      name: "What's new, new entries",
    })
    // Keep the test in this tab: the link opens the docs in a new tab.
    link.addEventListener("click", (event) => event.preventDefault(), {
      once: true,
    })
    await userEvent.click(link)
    await waitFor(() =>
      expect(
        canvas.getByRole("link", { name: "What's new" }),
      ).toBeInTheDocument(),
    )
    await expect(
      JSON.parse(
        window.localStorage.getItem("ctxpipe:userPreferences") ?? "{}",
      ),
    ).toMatchObject({ seenChangelogEntry: "2026-12-07" })
  },
})

/**
 * The Help list with no "What's new" row: the build has no published
 * changelog entry, so the side navigation shows no link to the changelog.
 */
export const NoPublishedEntry = meta.story({
  args: { newestEntryDate: null },
  parameters: {
    visual: {
      skip: "Behavior test: the row is not rendered, so the frame is empty.",
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByRole("list", { name: "Help" })
    await expect(canvas.queryByRole("link")).not.toBeInTheDocument()
  },
})
