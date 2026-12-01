"use client"
import { type DialogProps, Dialog as RACDialog } from "react-aria-components"

import { twMerge } from "@/lib/utils"

/**
 * The content frame of a modal or a popover: the padding, the scroll and the
 * dialog role. Put it in a `Modal` (or a `Popover`), and start it with a
 * `TitleBlock` of the `dialog` size. Use `AlertDialog` for a confirm step.
 */
export function Dialog(props: DialogProps) {
  return (
    <RACDialog
      {...props}
      className={twMerge(
        "outline outline-0 box-border trim-cap-start p-6 [[data-placement]>&]:p-4 max-h-[inherit] overflow-auto relative",
        props.className,
      )}
    />
  )
}
