/**
 * Follows the pointer from a press to its release, also outside the pressed
 * element. `onEnd` gets false when the browser canceled the drag.
 */
export function trackPointer(
  onMove: (event: PointerEvent) => void,
  onEnd: (completed: boolean) => void,
) {
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  const end = (completed: boolean) => {
    listeners.abort()
    onEnd(completed)
  }
  window.addEventListener("pointermove", onMove, options)
  window.addEventListener("pointerup", () => end(true), options)
  window.addEventListener("pointercancel", () => end(false), options)
}
