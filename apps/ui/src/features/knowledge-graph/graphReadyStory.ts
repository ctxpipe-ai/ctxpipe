import { within } from "storybook/test"

/**
 * Story-only wait of a graph play: it ends when the knowledge graph canvas in
 * `root` is ready for the user. The canvas mounts its tool rail ("Reset view")
 * when it shows the graph, at the end of its first layout.
 *
 * The time of the layout depends on the CPU, because the screenshot container
 * renders WebGL on the CPU. With one CPU and no network (`visual-capture.mjs
 * --cpus 1`), the longest graph play took about 11 s (CTX-2470). The bound
 * leaves room for a busy host, and is less than the 120 s that the runner gives
 * each story. It is a ceiling, not a delay: the wait ends when the canvas is
 * ready.
 */
export async function waitForGraphReady(root: HTMLElement) {
  await within(root).findByRole(
    "button",
    { name: "Reset view" },
    { timeout: 70_000 },
  )
}
