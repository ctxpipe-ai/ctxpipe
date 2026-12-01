"use client"
import { IconAlertCircle, IconInfoCircle } from "@tabler/icons-react"
import type { ReactNode } from "react"
import { chain } from "react-aria"
import type { DialogProps } from "react-aria-components"

import { Button } from "@/components/ui/Button"
import { Dialog } from "@/components/ui/Dialog"
import { TitleBlock } from "@/components/ui/TitleBlock"

interface AlertDialogProps extends Omit<DialogProps, "children"> {
  title: string
  children: ReactNode
  variant?: "info" | "destructive"
  actionLabel: string
  cancelLabel?: string
  onAction?: () => void
}

/**
 * A confirm step in a `Modal`: a title, a short text, a Cancel button and one
 * action button. Use it before an action that the user cannot undo, such as a
 * revoke, a disconnect or a delete. Use a `Dialog` for a modal that holds a
 * form or other content.
 */
export function AlertDialog({
  title,
  variant,
  cancelLabel,
  actionLabel,
  onAction,
  children,
  ...props
}: AlertDialogProps) {
  return (
    <Dialog role="alertdialog" {...props}>
      {({ close }) => (
        <>
          {/* The space on the right keeps the title clear of the icon. */}
          <TitleBlock
            size="dialog"
            title={title}
            description={children}
            className="pr-8"
          />
          {/* The icon centers on the cap height of the trimmed title. */}
          <div
            className={`w-6 h-6 absolute right-6 top-4.5 stroke-2 ${variant === "destructive" ? "text-destructive" : "text-blue-500"}`}
          >
            {variant === "destructive" ? (
              <IconAlertCircle aria-hidden />
            ) : (
              <IconInfoCircle aria-hidden />
            )}
          </div>
          <div className="mt-related flex justify-end gap-2">
            <Button
              variant="quiet"
              onPress={close}
              className="rounded-md !text-zinc-400 hover:!text-teal-500"
            >
              {cancelLabel || "Cancel"}
            </Button>
            <Button
              variant={variant === "destructive" ? "destructive" : "primary"}
              autoFocus
              onPress={chain(onAction, close)}
              className={
                variant !== "destructive"
                  ? "rounded-md !bg-teal-500 !text-black hover:!bg-teal-600"
                  : "rounded-md"
              }
            >
              {actionLabel}
            </Button>
          </div>
        </>
      )}
    </Dialog>
  )
}
