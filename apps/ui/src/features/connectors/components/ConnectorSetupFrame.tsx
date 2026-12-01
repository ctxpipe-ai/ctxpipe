import type { ReactNode } from "react"

import { Button } from "@/components/ui/Button"
import { TitleBlock } from "@/components/ui/TitleBlock"

/**
 * The frame of each connector setup dialog: a header, a body and a footer
 * on one grid. The header and the footer stay in view, and only the body
 * scrolls: the dialog (`Modal` with `flex flex-col`) is never taller than the
 * viewport, so the one Close control always shows. The leading markers of
 * the dialog (the mark, the step markers, the form checkboxes) start on the
 * left edge of the body. A scope list keeps its frame, with its checkboxes
 * inside it. See README.md in this folder.
 */
export function ConnectorSetupFrame(props: {
  icon: ReactNode
  title: string
  description: ReactNode
  onClose: () => void
  children: ReactNode
}) {
  return (
    <div className="flex min-h-0 flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b border-white/[0.06] p-6">
        <span aria-hidden className="ctx-node h-9 w-9 shrink-0">
          {props.icon}
        </span>
        <TitleBlock
          size="dialog"
          title={props.title}
          description={props.description}
          className="min-w-0"
        />
      </header>
      <div className="flex min-h-0 flex-col gap-group overflow-y-auto p-6">
        {props.children}
      </div>
      <footer className="flex shrink-0 justify-end border-t border-white/[0.06] p-6">
        <Button variant="secondary" onPress={props.onClose}>
          Close
        </Button>
      </footer>
    </div>
  )
}
