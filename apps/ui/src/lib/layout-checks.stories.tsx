import { IconBrandGithub, IconCheck, IconInfoCircle } from "@tabler/icons-react"
import { expect } from "storybook/test"

import { Button } from "@/components/ui/Button"
import { Card } from "@/components/ui/Card"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { TextField } from "@/components/ui/TextField"
import { Toolbar } from "@/components/ui/Toolbar"

import preview from "../../.storybook/preview"
import { layoutProblems } from "./layout-checks"

// These stories prove the layout checks of the screenshot capture
// (layout-checks.ts). For each rule, one story breaks the rule and one story
// has the fix. The play of each story runs the checks in the real browser.
// A story that breaks a rule accepts that rule in `parameters.visual.allow`,
// so its screenshot check passes; that proves the opt-out too.

const longUrl =
  "https://example-organization.atlassian.net/wiki/spaces/ENGINEERING/pages/1234567890/a-very-long-page-name"

// An alert with a long URL, and a card with a positioned label. `fixed`
// breaks the URL and keeps the label in the card.
function Overflow({ fixed }: { fixed: boolean }) {
  return (
    <div className="flex flex-col gap-4">
      <Alert breakUrl={fixed} />
      <Card className="h-16 w-72 p-3">
        <p>Repository card</p>
        <span
          className={`absolute top-3 whitespace-nowrap text-xs ${fixed ? "right-3" : "left-full"}`}
        >
          Update available
        </span>
      </Card>
    </div>
  )
}

// The shared alert, with a long URL that runs out of it when `breakUrl` is
// false.
function Alert({ breakUrl }: { breakUrl: boolean }) {
  return (
    <div className="w-72">
      <InlineAlert variant="error">
        <div className="space-y-2">
          <p>Could not load the capabilities of</p>
          {/* The alert wraps long words (`wrap-anywhere`); `wrap-normal`
              turns that off, so the unbroken URL runs out. */}
          <p className={breakUrl ? "break-all" : "wrap-normal"}>{longUrl}</p>
          <p className="truncate">
            A long line that ends with an ellipsis, on purpose
          </p>
          <div className="h-12 overflow-y-auto">
            <p>A scroll box shows its overflow on purpose.</p>
            <p>Line two.</p>
            <p>Line three.</p>
            <p>Line four.</p>
          </div>
        </div>
      </InlineAlert>
    </div>
  )
}

// A wizard body: a header icon and a checklist with filled rows. The boxes of
// the checklist and the icon have the same left edge; with `size-5` boxes,
// their centers are 2 px to the right of the center of the icon.
function Checklist({ box }: { box: "size-4" | "size-5" }) {
  return (
    <dialog
      open
      aria-label="Choose the scope"
      className="static m-0 flex w-96 flex-col gap-3 rounded-md border border-zinc-800 bg-zinc-950 p-4 text-sm text-zinc-100"
    >
      <h2 className="flex items-center gap-2 font-medium">
        <IconInfoCircle className="size-4" aria-hidden />
        Choose the scope
      </h2>
      <ul className="flex flex-col gap-2">
        {["Issues", "Projects", "Documents"].map((name) => (
          <li key={name} className="flex items-center gap-2 bg-zinc-900">
            <span
              className={`flex ${box} items-center justify-center rounded-md border border-zinc-400`}
            >
              <IconCheck className="size-3" aria-hidden />
            </span>
            {name}
          </li>
        ))}
      </ul>
      {/* A clearly indented column is a second axis, not an error. */}
      <p className="flex items-center gap-2 pl-6">
        <IconCheck className="size-4" aria-hidden />
        Nested detail
      </p>
    </dialog>
  )
}

// A stack of two cards of the same width. In `broken`, the body text of the
// first card starts 4 px left of the title after the icon tile, "Connected"
// ends 6 px inside the trailing edge of "Up to date", the label of the quiet
// "Change" button ends 10 px (its padding) inside its box on that edge, and
// the "Root folder" field is narrower than the "Name" field. The paragraph
// that wraps with an indent is prose, which the check leaves out.
function Cards({ broken }: { broken: boolean }) {
  return (
    <div className="flex w-96 flex-col gap-4 text-sm text-zinc-100">
      <Card className="gap-2 p-4">
        <div className="flex items-center gap-3">
          <span className="flex size-8 items-center justify-center rounded-md border border-zinc-700">
            <IconBrandGithub className="size-4" aria-hidden />
          </span>
          <h3 className="font-medium">GitHub</h3>
          <span className={`ml-auto text-zinc-400 ${broken ? "pr-1.5" : ""}`}>
            Connected
          </span>
        </div>
        <p className={broken ? "pl-10" : "pl-11"}>Used in two Workspaces</p>
        <p className={broken ? "pl-10" : "pl-11"}>Account acme-corp</p>
        {/* Prose that wraps, with a first-line indent: not on a line. */}
        <p className="pl-11 indent-1 text-zinc-400">
          Builds sync once a day until you add the webhook, then each build
          syncs when it ends.
        </p>
      </Card>
      <Card className="gap-2 p-4">
        <div className="flex items-center justify-between">
          <h3 className="font-medium">Repository</h3>
          <Button variant="quiet" size="sm" flush={broken ? undefined : "end"}>
            Change
          </Button>
        </div>
        <div className="flex items-center justify-between">
          <span>Format 3</span>
          <span>Up to date</span>
        </div>
        {["Name", "Root folder"].map((name) => (
          <TextField
            key={name}
            label={name}
            className={broken && name === "Root folder" ? "w-72" : "w-full"}
          />
        ))}
      </Card>
    </div>
  )
}

// Two buttons in a toolbar. In `broken`, the toolbar is so narrow that each
// label wraps to two lines. (The shared `Tab` does not wrap: its tab list
// scrolls.)
function NarrowToolbar({ broken }: { broken: boolean }) {
  return (
    <Toolbar
      aria-label="Repository source"
      className={`flex-nowrap ${broken ? "w-40" : "w-80"}`}
    >
      {["Select GitHub", "Paste URL"].map((label) => (
        <Button
          key={label}
          variant="secondary"
          className="h-auto min-h-9 flex-1 py-1.5"
        >
          {label}
        </Button>
      ))}
    </Toolbar>
  )
}

function Text({ className }: { className: string }) {
  return (
    <div className="w-72 rounded-md bg-zinc-900 p-3">
      <p className={`text-sm ${className}`}>The last sync ended 2 hours ago.</p>
    </div>
  )
}

const meta = preview.meta({
  title: "Testing/Layout checks",
})

const problemsIn = async (root: Element) => {
  await document.fonts.ready
  return layoutProblems(root)
}

/**
 * Test fixture that proves the overflow layout check: an alert URL and a card
 * label run out of their boxes.
 */
export const OverflowFound = meta.story({
  render: () => <Overflow fixed={false} />,
  parameters: {
    visual: {
      allow: {
        overflow: "A fixture that breaks the rule; its play proves the check.",
      },
    },
    review: {
      kind: "component",
    },
  },
  play: async ({ canvasElement }) => {
    const problems = await problemsIn(canvasElement)
    // The paragraph with the URL (the alert around it is not named again),
    // and the card that its positioned label runs out of.
    await expect(problems.map((problem) => problem.rule)).toEqual([
      "overflow",
      "overflow",
    ])
    await expect(problems[0].element).toMatch(
      /^p "https:\/\/example-organization/,
    )
    await expect(problems[0].detail).toMatch(
      /^text runs [\d.]+ px past the right edge of its [\d.]+ px wide box$/,
    )
    await expect(problems[1].element).toMatch(/^div\[data-slot=card\]/)
    await expect(problems[1].detail).toMatch(
      /^text of a positioned layer runs [\d.]+ px past the right edge of div/,
    )
  },
})

/**
 * Test fixture that proves the overflow layout check: the alert URL wraps and
 * the card label stays in its card.
 */
export const OverflowFixed = meta.story({
  parameters: {
    review: {
      kind: "component",
    },
  },
  render: () => <Overflow fixed />,
  play: async ({ canvasElement }) => {
    // The ellipsis line and the scroll box overflow on purpose.
    await expect(await problemsIn(canvasElement)).toEqual([])
  },
})

/**
 * Test fixture that proves the axes layout check: the checklist boxes sit 2 px
 * off the axis of the header icon.
 */
export const AxesFound = meta.story({
  render: () => <Checklist box="size-5" />,
  parameters: {
    visual: {
      allow: {
        axes: "A fixture that breaks the rule; its play proves the check.",
      },
    },
    review: {
      kind: "component",
    },
  },
  play: async ({ canvasElement }) => {
    const problems = await problemsIn(canvasElement)
    // Each filled row holds one marker, so the rows are one column.
    await expect(problems.map((problem) => problem.rule)).toEqual(["axes"])
    await expect(problems[0].element).toMatch(
      /^dialog\[aria-label="Choose the scope"\]/,
    )
    await expect(problems[0].detail).toMatch(
      /^4 leading markers sit on 2 near axes \(center x [\d.]+, [\d.]+\): the centers differ by 2 px\. First: svg/,
    )
  },
})

/**
 * Test fixture that proves the axes layout check: the checklist boxes sit on
 * the same axis as the header icon.
 */
export const AxesFixed = meta.story({
  parameters: {
    review: {
      kind: "component",
    },
  },
  render: () => <Checklist box="size-4" />,
  play: async ({ canvasElement }) => {
    await expect(await problemsIn(canvasElement)).toEqual([])
  },
})

/**
 * Test fixture that proves the contrast layout check: a line of text has too
 * little contrast.
 */
export const ContrastFound = meta.story({
  render: () => <Text className="text-zinc-600" />,
  parameters: {
    visual: {
      allow: {
        contrast: "A fixture that breaks the rule; its play proves the check.",
      },
    },
    review: {
      kind: "component",
    },
  },
  play: async ({ canvasElement }) => {
    const problems = await problemsIn(canvasElement)
    await expect(problems.map((problem) => problem.rule)).toEqual(["contrast"])
    await expect(problems[0].element).toBe(
      'p "The last sync ended 2 hours ago."',
    )
    await expect(problems[0].detail).toMatch(/is below 4\.5:1/)
  },
})

/**
 * Test fixture that proves the contrast layout check: the same line of text has
 * enough contrast.
 */
export const ContrastFixed = meta.story({
  parameters: {
    review: {
      kind: "component",
    },
  },
  render: () => <Text className="text-zinc-300" />,
  play: async ({ canvasElement }) => {
    await expect(await problemsIn(canvasElement)).toEqual([])
  },
})

/**
 * Test fixture that proves the edges layout check: in a stack of two cards,
 * the body text misses the title line by 4 px, "Connected" misses the
 * trailing edge by 6 px, the label of the quiet "Change" button misses it by
 * 10 px, and two fields end at different edges.
 */
export const EdgesFound = meta.story({
  render: () => <Cards broken />,
  parameters: {
    visual: {
      allow: {
        edges: "A fixture that breaks the rule; its play proves the check.",
      },
    },
    review: {
      kind: "component",
    },
  },
  play: async ({ canvasElement }) => {
    const problems = await problemsIn(canvasElement)
    await expect(problems.map((problem) => problem.rule)).toEqual([
      "edges",
      "edges",
      "edges",
      "edges",
    ])
    const details = problems.map((problem) => problem.detail).sort()
    await expect(details[0]).toMatch(
      /^2 fields start at x [\d.]+ and end at 2 edges/,
    )
    await expect(details[1]).toMatch(
      /^leading text lines sit on two near edges, .*they differ by 4 px\. Off the line: h3 "GitHub"/,
    )
    await expect(details[2]).toMatch(
      /^the label of a quiet button ends 10 px left of the line x [\d.]+; .*Off the line: button "Change"/,
    )
    await expect(details[3]).toMatch(
      /^trailing texts sit on two near edges, .*they differ by 6 px\./,
    )
  },
})

/**
 * Test fixture that proves the edges layout check: the cards share their
 * text line, their trailing edge and the edge of their fields.
 */
export const EdgesFixed = meta.story({
  parameters: {
    review: {
      kind: "component",
    },
  },
  render: () => <Cards broken={false} />,
  play: async ({ canvasElement }) => {
    await expect(await problemsIn(canvasElement)).toEqual([])
  },
})

/**
 * Test fixture that proves the wrap layout check: the two button labels wrap
 * in a narrow toolbar.
 */
export const WrapFound = meta.story({
  render: () => <NarrowToolbar broken />,
  parameters: {
    visual: {
      allow: {
        wrap: "A fixture that breaks the rule; its play proves the check.",
      },
    },
    review: {
      kind: "component",
    },
  },
  play: async ({ canvasElement }) => {
    const problems = await problemsIn(canvasElement)
    await expect(problems.map((problem) => problem.rule)).toEqual(["wrap"])
    await expect(problems[0].element).toMatch(
      /^div\[role=toolbar\]\[aria-label="Repository source"\]/,
    )
    await expect(problems[0].detail).toMatch(
      /^2 labels wrap to two or more lines in a [\d.]+ px wide toolbar: "Select GitHub" \(2 lines\), "Paste URL" \(2 lines\)$/,
    )
  },
})

/**
 * Test fixture that proves the wrap layout check: the button labels fit on
 * one line.
 */
export const WrapFixed = meta.story({
  parameters: {
    review: {
      kind: "component",
    },
  },
  render: () => <NarrowToolbar broken={false} />,
  play: async ({ canvasElement }) => {
    await expect(await problemsIn(canvasElement)).toEqual([])
  },
})
