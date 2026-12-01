"use client"

import { IconCheck, IconCopy } from "@tabler/icons-react"
import { useState } from "react"

import { Button } from "@/components/ui/Button"

/**
 * Shows a value that a person must paste into a provider console, with a
 * button that copies it. Connector setup steps use it for callback and webhook
 * URLs and for the Notion verification token. With `showLabel`, the label
 * shows above the value. The parent gives the space above it.
 */
export function CopyableUrl({
  url,
  label,
  showLabel = false,
}: {
  url?: string
  label: string
  showLabel?: boolean
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">(
    "idle",
  )
  const display = url ?? "…"

  const onCopy = async () => {
    if (!url) return
    try {
      await navigator.clipboard.writeText(url)
      setCopyState("copied")
      window.setTimeout(() => setCopyState("idle"), 2000)
    } catch {
      setCopyState("error")
      window.setTimeout(() => setCopyState("idle"), 2000)
    }
  }

  return (
    <div className="flex flex-col gap-pair">
      {showLabel ? <p className="type-label text-foreground">{label}</p> : null}
      <div className="flex w-full min-w-0 items-stretch overflow-hidden rounded-md border border-border bg-muted/50">
        <div className="flex min-h-10 min-w-0 flex-1 items-center overflow-x-auto px-2">
          <code className="break-all font-mono text-sm text-muted-foreground">
            {display}
          </code>
        </div>
        <div className="flex shrink-0 items-stretch border-l border-border">
          <Button
            type="button"
            variant="quiet"
            size="sm"
            // The button is a cell that fills the height of the value row.
            className={
              copyState === "copied"
                ? "h-full min-h-10 w-11 shrink-0 rounded-md px-0 text-emerald-600 hover:bg-emerald-500/10 hover:text-emerald-600 dark:text-emerald-400"
                : "h-full min-h-10 w-11 shrink-0 rounded-md px-0 text-primary hover:bg-primary/10"
            }
            aria-label={
              copyState === "copied" ? `${label} copied` : `Copy ${label}`
            }
            isDisabled={!url}
            onPress={() => void onCopy()}
          >
            {copyState === "copied" ? (
              <IconCheck aria-hidden />
            ) : (
              <IconCopy aria-hidden />
            )}
          </Button>
        </div>
      </div>
      {copyState === "error" ? (
        <output aria-live="polite" className="block type-meta text-destructive">
          Could not copy — copy it manually.
        </output>
      ) : null}
    </div>
  )
}
