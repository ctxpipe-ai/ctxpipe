import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
} from "react"

/**
 * Follows one pointer from a press of the main button to its release, also
 * outside the pressed element. A second press during a drag does nothing. The
 * drag stops with no call when the component unmounts. `onEnd` gets false when
 * the browser canceled the drag.
 */
export function usePointerDrag() {
  const dragRef = useRef<AbortController | null>(null)
  useEffect(() => () => dragRef.current?.abort(), [])

  return useCallback(
    (
      press: ReactPointerEvent,
      onMove: (event: PointerEvent) => void,
      onEnd: (completed: boolean) => void,
    ) => {
      if (press.button !== 0 || dragRef.current) return
      press.preventDefault()
      const drag = new AbortController()
      dragRef.current = drag
      const { pointerId } = press
      const end = (event: PointerEvent, completed: boolean) => {
        if (event.pointerId !== pointerId) return
        drag.abort()
        dragRef.current = null
        onEnd(completed)
      }
      const options = { signal: drag.signal }
      window.addEventListener(
        "pointermove",
        (event) => {
          if (event.pointerId === pointerId) onMove(event)
        },
        options,
      )
      window.addEventListener("pointerup", (event) => end(event, true), options)
      window.addEventListener(
        "pointercancel",
        (event) => end(event, false),
        options,
      )
    },
    [],
  )
}
