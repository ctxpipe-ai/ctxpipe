import {
  expect,
  fireEvent,
  fn,
  userEvent,
  waitFor,
  within,
} from "storybook/test"

import preview from "../../../.storybook/preview"
import { waitForGraphReady } from "./graphReadyStory"
import {
  KnowledgeGraphCosmographCanvas,
  type KnowledgeGraphSelectionEvent,
} from "./KnowledgeGraphCosmographCanvas"

/** The place of a node on the screen. Its label is 5 px above its circle. */
function nodePlace(root: HTMLElement, label: string) {
  const box = within(root)
    .getByText(label, { selector: ".css-label--label" })
    .getBoundingClientRect()
  return { clientX: box.left + box.width / 2, clientY: box.bottom + 10 }
}

/** Drags the primary pointer over `target`, from the first place to the last. */
function drag(
  target: Element,
  [first, ...others]: { clientX: number; clientY: number }[],
) {
  fireEvent.pointerDown(target, { ...first, button: 0, isPrimary: true })
  for (const place of others) {
    fireEvent.pointerMove(target, { ...place, isPrimary: true })
  }
  fireEvent.pointerUp(target, { ...others.at(-1), isPrimary: true })
}

const meta = preview.meta({
  title: "Components/Knowledge Graph/Cosmograph Canvas",
  component: KnowledgeGraphCosmographCanvas,
  decorators: [
    (Story) => (
      <div className="relative h-[min(44rem,100vh)] w-[min(72rem,100vw)] overflow-hidden bg-zinc-950">
        <Story />
      </div>
    ),
  ],
  parameters: { layout: "fullscreen", review: { kind: "component" } },
  args: {
    onPointClick: fn(),
    onBackgroundClick: fn(),
    onSelectionChange: fn(),
    points: [
      {
        id: "auth",
        label: "Authentication",
        kind: "Capability",
        summary: "User identity and access",
        degree: 5,
      },
      {
        id: "api",
        label: "Public API",
        kind: "Service",
        summary: "HTTP application boundary",
        degree: 4,
      },
      {
        id: "worker",
        label: "Ingestion worker",
        kind: "Service",
        summary: "Repository processing",
        degree: 3,
      },
      {
        id: "postgres",
        label: "PostgreSQL",
        kind: "Technology",
        summary: "Primary persistence",
        degree: 3,
      },
      {
        id: "github",
        label: "GitHub",
        kind: "Integration",
        summary: "Repository source",
        degree: 2,
      },
      {
        id: "events",
        label: "Domain events",
        kind: "Pattern",
        summary: "Asynchronous coordination",
        degree: 1,
      },
    ],
    links: [
      {
        source: "api",
        target: "auth",
        predicate: "uses",
        confidence: 0.95,
        lastObservedAt: "2026-07-27T00:00:00.000Z",
        lastObservedAtMs: Date.parse("2026-07-27T00:00:00.000Z"),
      },
      {
        source: "api",
        target: "postgres",
        predicate: "stores data in",
        confidence: 0.9,
        lastObservedAt: "2026-07-25T00:00:00.000Z",
        lastObservedAtMs: Date.parse("2026-07-25T00:00:00.000Z"),
      },
      {
        source: "worker",
        target: "postgres",
        predicate: "stores data in",
        confidence: 0.88,
        lastObservedAt: "2026-07-24T00:00:00.000Z",
        lastObservedAtMs: Date.parse("2026-07-24T00:00:00.000Z"),
      },
      {
        source: "worker",
        target: "github",
        predicate: "reads from",
        confidence: 0.85,
        lastObservedAt: "2026-07-22T00:00:00.000Z",
        lastObservedAtMs: Date.parse("2026-07-22T00:00:00.000Z"),
      },
      {
        source: "worker",
        target: "events",
        predicate: "publishes",
        confidence: 0.72,
        lastObservedAt: "2026-07-20T00:00:00.000Z",
        lastObservedAtMs: Date.parse("2026-07-20T00:00:00.000Z"),
      },
      {
        source: "auth",
        target: "github",
        predicate: "integrates with",
        confidence: 0.68,
        lastObservedAt: "2026-07-18T00:00:00.000Z",
        lastObservedAtMs: Date.parse("2026-07-18T00:00:00.000Z"),
      },
    ],
  },
})

/**
 * Graph canvas of the knowledge graph, where a user explores how the knowledge
 * of a Workspace links: the layout settled, so the controls, the search, the
 * legends and the timeline show.
 */
export const NativeLegends = meta.story({
  // The layout still moves when the play ends, and the labels move with it.
  // The capture hides both.
  parameters: {
    visual: { masks: ["canvas", ".css-label--labels-container"] },
  },
  play: async ({ canvasElement }) => {
    await waitForGraphReady(canvasElement)
  },
})

/**
 * Graph canvas of the knowledge graph, where a user explores how the files of a
 * Workspace link: the canvas in a narrow pane.
 */
export const PaneNarrow = meta.story({
  decorators: [
    (Story) => (
      <div className="@container relative h-[32rem] w-96 overflow-hidden bg-zinc-950">
        <Story />
      </div>
    ),
  ],
  // With reduced motion the graph shows when its layout has stopped, so the
  // screenshot holds the nodes and their labels.
  tags: ["reduced-motion"],
  play: async ({ canvasElement }) => {
    await waitForGraphReady(canvasElement)
  },
})

/**
 * Graph canvas of the knowledge graph, where a user explores how the files of a
 * Workspace link: the canvas in a wide pane.
 */
export const PaneWide = meta.story({
  decorators: [
    (Story) => (
      <div className="relative h-[32rem] w-full max-w-5xl overflow-hidden bg-zinc-950">
        <Story />
      </div>
    ),
  ],
  // With reduced motion the graph shows when its layout has stopped, so the
  // screenshot holds the nodes and their labels.
  tags: ["reduced-motion"],
  play: async ({ canvasElement }) => {
    await waitForGraphReady(canvasElement)
  },
})

/**
 * Graph canvas of the knowledge graph, where a user explores how the files of a
 * Workspace link: the node drawer is open and is the focused layer. The search
 * and the timeline dim and do not take input.
 */
export const DrawerOpenDimsOverlays = meta.story({
  args: { drawerOpen: true },
  // The layout still moves when the play ends, and the labels move with it.
  // The capture hides both.
  parameters: {
    visual: { masks: ["canvas", ".css-label--labels-container"] },
  },
  play: async ({ canvasElement }) => {
    await waitForGraphReady(canvasElement)
    const search = within(canvasElement).getByLabelText("Search nodes")
    const overlay = search.closest("[inert]")
    await expect(overlay).not.toBeNull()
    await expect(getComputedStyle(overlay as Element).opacity).toBe("0.4")
    search.focus()
    await expect(search).not.toHaveFocus()
  },
})

/**
 * Graph canvas of the knowledge graph, where a user finds a node by name: the
 * user typed "service" in the search, and the list under it offers Focus 2
 * results above the two matching nodes. The play checks that Focus is a house
 * button and that its label starts at the same x as the node names below it.
 */
export const SearchFocusesMatches = meta.story({
  // The layout still moves when the play ends, and the labels move with it.
  // The capture hides both.
  parameters: {
    visual: { masks: ["canvas", ".css-label--labels-container"] },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitForGraphReady(canvasElement)
    await userEvent.type(canvas.getByLabelText("Search nodes"), "service")
    const focus = await canvas.findByRole("button", { name: "Focus 2 results" })
    // The node has a label with the same text on the canvas.
    const match = canvas.getByText("Public API", { selector: "button span" })
    await document.fonts.ready
    // A house button sizes itself from its text: 36px at text-sm.
    expect(focus.getBoundingClientRect().height).toBe(36)
    const textLeft = (element: Element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      return range.getBoundingClientRect().left
    }
    expect(textLeft(focus)).toBeCloseTo(textLeft(match), 0)
  },
})

const timelineSelections =
  fn<(selection: KnowledgeGraphSelectionEvent | null) => void>()

/**
 * Graph canvas of the knowledge graph, where a user explores how the files of a
 * Workspace link: the timeline played the history with no brushed range and is
 * paused. Play starts from the first part of the history and moves the window
 * forward, with one selection for each step.
 */
export const TimelinePlaysWithoutRange = meta.story({
  args: { onSelectionChange: timelineSelections },
  // The layout still moves when the play ends, and the labels move with it.
  // The capture hides both.
  parameters: {
    visual: { masks: ["canvas", ".css-label--labels-container"] },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitForGraphReady(canvasElement)
    const playButton = canvas.getByRole("button", { name: "Play history" })
    // The playback moves the range one step on each tick of a 50 ms
    // interval. A pause after a wait can come one or two steps late, and then
    // the screenshot changes. Thus the play pauses in the third selection
    // callback, which is in the tick: the next tick does not occur.
    const steps = 3
    timelineSelections.mockClear()
    timelineSelections.mockImplementation(() => {
      if (timelineSelections.mock.calls.length !== steps) return
      canvas.getByRole("button", { name: "Pause history" }).click()
    })
    await userEvent.click(playButton)
    await waitFor(() => expect(timelineSelections).toHaveBeenCalledTimes(steps))
    await canvas.findByRole("button", { name: "Play history" })
    await expect(timelineSelections).toHaveBeenCalledTimes(steps)

    const starts = timelineSelections.mock.calls.map(([selection]) => {
      if (selection?.source !== "timeline") {
        throw new Error("Playback must send only timeline selections")
      }
      return selection.range.from
    })
    for (const [i, start] of starts.slice(1).entries()) {
      await expect(start).toBeGreaterThan(starts[i] ?? start)
    }
  },
})

/**
 * Graph canvas of the knowledge graph, where a user explores how the files of a
 * Workspace link: the user clicked the node Public API. The node has a ring, its
 * neighbors stay bright with their labels, and all other nodes are dim.
 */
export const NodeSelected = meta.story({
  tags: ["reduced-motion"],
  play: async ({ canvasElement, args }) => {
    await waitForGraphReady(canvasElement)
    await document.fonts.ready
    const graph = canvasElement.querySelector("canvas")
    if (!graph) throw new Error("The engine made no canvas")
    const place = nodePlace(canvasElement, "Public API")
    fireEvent.pointerMove(graph, { ...place, isPrimary: true })
    fireEvent.pointerDown(graph, { ...place, isPrimary: true })
    fireEvent.click(graph, place)
    await expect(args.onPointClick).toHaveBeenCalledTimes(1)
    await expect(args.onPointClick).toHaveBeenCalledWith("api")
    await expect(args.onBackgroundClick).not.toHaveBeenCalled()
    // Only the node and its neighbors keep a label.
    const labels = [...canvasElement.querySelectorAll(".css-label--label")]
    await expect(labels.map((label) => label.textContent).sort()).toEqual([
      "Authentication",
      "PostgreSQL",
      "Public API",
    ])
  },
})

/**
 * Graph canvas of the knowledge graph, where a user explores how the files of a
 * Workspace link: the user drew a lasso around the node Ingestion worker. That
 * node stays bright, all others are dim, and the lasso tool is off again.
 */
export const LassoSelected = meta.story({
  tags: ["reduced-motion"],
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await waitForGraphReady(canvasElement)
    await document.fonts.ready
    const { clientX: x, clientY: y } = nodePlace(
      canvasElement,
      "Ingestion worker",
    )
    await userEvent.click(canvas.getByRole("button", { name: "Lasso select" }))
    const lasso = canvasElement.querySelector("[data-lasso]")
    if (!lasso) throw new Error("The lasso tool is not on")
    drag(lasso, [
      { clientX: x - 20, clientY: y - 20 },
      { clientX: x + 20, clientY: y - 20 },
      { clientX: x + 20, clientY: y + 20 },
      { clientX: x - 20, clientY: y + 20 },
    ])
    await canvas.findByRole("button", { name: "Lasso select" })
    await expect(args.onSelectionChange).toHaveBeenCalledTimes(1)
    await expect(args.onSelectionChange).toHaveBeenCalledWith({
      source: "lasso",
      nodeIds: ["worker"],
    })
  },
})

/**
 * Graph canvas of the knowledge graph, where a user explores how the files of a
 * Workspace link: the user dragged over the first half of the timeline. The
 * nodes and edges that were last observed in that range stay bright.
 */
export const TimeRangeSelected = meta.story({
  tags: ["reduced-motion"],
  play: async ({ canvasElement, args }) => {
    await waitForGraphReady(canvasElement)
    await document.fonts.ready
    const brush = canvasElement.querySelector("[data-timeline-brush]")
    if (!brush) throw new Error("The timeline has no brush")
    const box = brush.getBoundingClientRect()
    const clientY = box.top + box.height / 2
    // The bars start 5 px from each side of the timeline.
    const at = (share: number) => ({
      clientX: box.left + 5 + (box.width - 10) * share,
      clientY,
    })
    drag(brush, [at(0.1), at(0.3), at(0.5)])
    await expect(args.onSelectionChange).toHaveBeenCalledTimes(1)
    const day = 24 * 60 * 60 * 1000
    const start = Date.parse("2026-07-18T00:00:00.000Z")
    await expect(args.onSelectionChange).toHaveBeenCalledWith({
      source: "timeline",
      range: {
        from: expect.closeTo(start + 0.9 * day, -3),
        to: expect.closeTo(start + 4.5 * day, -3),
      },
    })
    await expect(
      canvasElement.querySelector("[data-timeline-range]"),
    ).toBeInTheDocument()
  },
})

/**
 * Graph canvas of the knowledge graph, where a user explores how the files of a
 * Workspace link: the user drew a lasso while the history played, and then moved
 * the end of the time range with the keyboard. The lasso stops the playback, and
 * the time range takes the place of the lasso.
 */
export const LassoThenTimelineEdge = meta.story({
  tags: ["reduced-motion"],
  parameters: {
    visual: {
      skip: "Behavior test: LassoSelected and TimeRangeSelected show the states.",
    },
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    await waitForGraphReady(canvasElement)
    await document.fonts.ready
    const { clientX: x, clientY: y } = nodePlace(
      canvasElement,
      "Ingestion worker",
    )
    await userEvent.click(canvas.getByRole("button", { name: "Play history" }))
    await userEvent.click(canvas.getByRole("button", { name: "Lasso select" }))
    const lasso = canvasElement.querySelector("[data-lasso]")
    if (!lasso) throw new Error("The lasso tool is not on")
    drag(lasso, [
      { clientX: x - 20, clientY: y - 20 },
      { clientX: x + 20, clientY: y - 20 },
      { clientX: x + 20, clientY: y + 20 },
      { clientX: x - 20, clientY: y + 20 },
    ])
    await canvas.findByRole("button", { name: "Play history" })
    await expect(
      canvasElement.querySelector("[data-timeline-range]"),
    ).not.toBeInTheDocument()
    await expect(args.onSelectionChange).toHaveBeenLastCalledWith({
      source: "lasso",
      nodeIds: ["worker"],
    })

    // A key press on the edge of the range gives this change.
    const rangeEnd = canvas.getByRole("slider", { name: "Range end" })
    fireEvent.change(rangeEnd, { target: { value: "179" } })
    const start = Date.parse("2026-07-18T00:00:00.000Z")
    const end = Date.parse("2026-07-27T00:00:00.000Z")
    await expect(args.onSelectionChange).toHaveBeenLastCalledWith({
      source: "timeline",
      range: {
        from: start,
        to: expect.closeTo(end - (end - start) / 180, -3),
      },
    })
    // The graph has more than the lasso again: the labels of the range show.
    await waitFor(() =>
      expect(
        canvasElement.querySelectorAll(".css-label--label").length,
      ).toBeGreaterThan(1),
    )
    fireEvent.change(rangeEnd, { target: { value: "180" } })
    await expect(args.onSelectionChange).toHaveBeenLastCalledWith(null)
  },
})

/**
 * Graph canvas of the knowledge graph, where a user explores how the files of a
 * Workspace link: the user pressed Capture screenshot. The play reads the PNG
 * that the browser downloads and finds the color of a node in it.
 */
export const ScreenshotHoldsGraph = meta.story({
  tags: ["reduced-motion"],
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as PaneWide.",
    },
  },
  play: async ({ canvasElement }) => {
    await waitForGraphReady(canvasElement)
    const downloads: HTMLAnchorElement[] = []
    const images: Blob[] = []
    const click = HTMLAnchorElement.prototype.click
    const createObjectURL = URL.createObjectURL
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      downloads.push(this)
    }
    URL.createObjectURL = (image: Blob) => {
      images.push(image)
      return createObjectURL(image)
    }
    try {
      await userEvent.click(
        within(canvasElement).getByRole("button", {
          name: "Capture screenshot",
        }),
      )
      await waitFor(() => expect(downloads).toHaveLength(1))
    } finally {
      HTMLAnchorElement.prototype.click = click
      URL.createObjectURL = createObjectURL
    }
    await expect(downloads[0]?.download).toBe("ctxpipe-knowledge-graph.png")
    const [image] = images
    if (!image) throw new Error("No image")
    const bitmap = await createImageBitmap(image)
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext(
      "2d",
    )
    if (!context) throw new Error("No 2D context")
    context.drawImage(bitmap, 0, 0)
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height)
    // The color of the most frequent kind, Service: #0f5fa8.
    let nodePixels = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === 0x0f && data[i + 1] === 0x5f && data[i + 2] === 0xa8)
        nodePixels++
    }
    await expect(nodePixels).toBeGreaterThan(20)
  },
})

/**
 * Graph canvas of the knowledge graph, where a user explores how the files of a
 * Workspace link: the browser has WebGL 2 turned off, so a clear message shows
 * instead of a blank canvas.
 */
export const NoWebGL = meta.story({
  parameters: {
    intent:
      "Catches a graph canvas that fails with no message when the browser has no WebGL 2. It must show that the browser cannot show the graph. Not for graph data or layout.",
  },
  tags: ["required"],
  beforeEach: () => {
    const getContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      kind: string,
      ...rest: unknown[]
    ) {
      if (kind === "webgl2") return null
      return Reflect.apply(getContext, this, [kind, ...rest])
    } as typeof getContext
    return () => {
      HTMLCanvasElement.prototype.getContext = getContext
    }
  },
  play: async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByText(
        "This browser cannot show the graph",
      ),
    ).toBeVisible()
  },
})
