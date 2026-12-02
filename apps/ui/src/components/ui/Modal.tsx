"use client"
import { useEffect, useSyncExternalStore } from "react"
import type { ModalOverlayProps, ModalRenderProps } from "react-aria-components"
import {
  composeRenderProps,
  ModalOverlay,
  Modal as RACModal,
} from "react-aria-components"

import { tv } from "@/lib/utils"

/*
 * A closed modal leaves the page at once. React Aria keeps a closing modal
 * until each running animation of the overlay and the modal ends. An
 * animation ends only on a frame, and a busy page draws few frames, so a
 * 100 ms fade-out kept the modal for more than 1 second (CTX-1931). Thus
 * there is no exit animation, and `playsEnterAnimation` stops the enter
 * animation when the modal closes while it fades in.
 *
 * `duration-100` also sets `transition-duration`, and the initial
 * `transition-property` is `all`. A new page height or content height then
 * makes a height transition, and React Aria also waits for it. The next change
 * cancels it, React Aria ignores the cancel, and so never removes the modal.
 * `transition-none` stops this.
 */
const playsEnterAnimation = ({ isEntering, isExiting }: ModalRenderProps) =>
  isEntering && !isExiting

const overlayStyles = tv({
  base: "transition-none absolute top-0 left-0 w-full h-(--page-height) isolate z-20 bg-black/[45%] text-center backdrop-blur-sm",
  variants: {
    isEntering: {
      true: "animate-in fade-in duration-100 ease-out",
    },
  },
})

const modalStyles = tv({
  base: "transition-none font-sans w-full min-h-0 min-w-0 max-h-[calc(var(--visual-viewport-height)*.9)] overflow-x-hidden overflow-y-auto overscroll-contain rounded-md bg-zinc-950/95 border border-zinc-800 text-zinc-100 forced-colors:bg-[Canvas] text-left align-middle shadow-2xl bg-clip-padding",
  variants: {
    size: {
      default: "max-w-[min(90vw,450px)]",
      medium: "max-w-[min(92vw,36rem)]",
      wide: "max-w-[min(94vw,960px)]",
    },
    isEntering: {
      true: "animate-in zoom-in-105 ease-out duration-100",
    },
  },
  defaultVariants: {
    size: "default",
  },
})

/** How many modals are on the page. Every modal dialog uses this Modal. */
let openModals = 0
const openModalListeners = new Set<() => void>()

function subscribeOpenModals(listener: () => void) {
  openModalListeners.add(listener)
  return () => {
    openModalListeners.delete(listener)
  }
}

function addOpenModals(change: number) {
  openModals += change
  for (const listener of openModalListeners) listener()
}

/** Counts this modal while it is on the page. */
function OpenModalMarker() {
  useEffect(() => {
    addOpenModals(1)
    return () => addOpenModals(-1)
  }, [])
  return null
}

/** True while a modal dialog is on the page. */
export function useIsModalOpen() {
  return useSyncExternalStore(
    subscribeOpenModals,
    () => openModals > 0,
    () => false,
  )
}

type ModalSize = "default" | "medium" | "wide"
type ModalPlacement = "center" | "top"

const frameStyles = tv({
  base: "sticky top-0 left-0 box-border flex h-(--visual-viewport-height) w-full justify-center",
  variants: {
    placement: {
      center: "items-center",
      top: "items-start pt-16",
    },
  },
  defaultVariants: {
    placement: "center",
  },
})

/**
 * The overlay and the frame of a modal: it dims the page, centers the frame
 * (or puts it at the top) and gives it a width (`size`). Put a `Dialog` in it
 * for the content, or an `AlertDialog` for a confirm step. Use a `Popover`
 * for a small panel that stays next to its trigger and does not block the
 * page.
 */
export function Modal(
  props: ModalOverlayProps & { size?: ModalSize; placement?: ModalPlacement },
) {
  const {
    children,
    size = "default",
    placement = "center",
    className,
    ...overlayProps
  } = props
  return (
    <ModalOverlay
      {...overlayProps}
      className={(renderProps) =>
        overlayStyles({ isEntering: playsEnterAnimation(renderProps) })
      }
    >
      <OpenModalMarker />
      <div className={frameStyles({ placement })}>
        <RACModal
          // The layout checks of the screenshot capture find each modal by
          // this attribute (apps/ui/src/lib/layout-checks.ts).
          data-slot="modal"
          className={composeRenderProps(
            className,
            (userClassName, renderProps) =>
              modalStyles({
                isEntering: playsEnterAnimation(renderProps),
                size,
                className: userClassName,
              }),
          )}
        >
          {children}
        </RACModal>
      </div>
    </ModalOverlay>
  )
}
