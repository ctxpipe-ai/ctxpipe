import { IconCheck, IconCopy, IconEye, IconEyeOff } from "@tabler/icons-react"
import { useState } from "react"

import { Button } from "@/components/ui/Button"

type CopyState = "idle" | "copied" | "error"

type CopyableBlockProps = {
  /** The value to copy. While it loads (`undefined`), the box shows "…". */
  value: string | undefined
  /** A label above the box, with the `pair` space, when no text names it. */
  label?: string
  /**
   * The value breaks onto more lines (a long URL that the user must check),
   * and does not scroll in its box.
   */
  wrap?: boolean
  copiedAriaLabel: string
  copyAriaLabel: string
  copyErrorMessage?: string
  /** Runs once for each copy that worked. */
  onCopied?: () => void
  /** Runs once for each copy that the browser refused. */
  onCopyFailed?: () => void
  variant?: "default" | "secret"
  revealAriaLabel?: string
  hideAriaLabel?: string
}

/**
 * A value in a mono box with a copy button, such as a command, a URL or a
 * token. Use `variant="secret"` for a key or a secret: dots hide the value
 * until the user presses the eye button. The button shows a check after the
 * copy, and a short error line when the browser refuses it. Give `label`
 * when no text above the box names the value.
 */
export function CopyableBlock({
  value = "",
  label,
  wrap = false,
  copiedAriaLabel,
  copyAriaLabel,
  copyErrorMessage = "Could not copy. Select the text and copy it.",
  onCopied,
  onCopyFailed,
  variant = "default",
  revealAriaLabel = "Show value",
  hideAriaLabel = "Hide value",
}: CopyableBlockProps) {
  const [copyState, setCopyState] = useState<CopyState>("idle")
  const [isSecretVisible, setIsSecretVisible] = useState(false)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopyState("copied")
      onCopied?.()
      window.setTimeout(() => setCopyState("idle"), 2000)
    } catch {
      onCopyFailed?.()
      setCopyState("error")
      window.setTimeout(() => setCopyState("idle"), 2000)
    }
  }

  const block = (
    <>
      <div className="flex w-full min-w-0 items-stretch overflow-hidden rounded-md border border-border bg-muted/50">
        <div className="flex min-h-10 min-w-0 flex-1 items-stretch">
          <div
            className={
              variant === "secret" && isSecretVisible && value
                ? "min-w-0 flex-1 px-2 py-2 font-mono text-xs text-foreground"
                : variant === "secret"
                  ? "flex min-h-10 min-w-0 flex-1 items-center px-2 font-mono text-xs text-foreground"
                  : wrap
                    ? "flex min-h-10 min-w-0 flex-1 items-center px-2 py-2"
                    : "flex min-h-10 min-w-0 flex-1 items-center overflow-x-auto px-2"
            }
          >
            {variant === "secret" ? (
              value ? (
                isSecretVisible ? (
                  <span className="inline-block break-all select-text">
                    {value}
                  </span>
                ) : (
                  <span
                    className="block min-w-0 truncate select-none tracking-wider"
                    aria-hidden="true"
                  >
                    {"•".repeat(value.length)}
                  </span>
                )
              ) : (
                <span className="text-muted-foreground">…</span>
              )
            ) : (
              <code
                className={`font-mono text-sm text-foreground ${wrap ? "break-all" : "whitespace-nowrap"}`}
              >
                {value || <span className="text-muted-foreground">…</span>}
              </code>
            )}
          </div>
          {variant === "secret" ? (
            <div className="flex shrink-0 items-stretch border-l border-border">
              <Button
                type="button"
                variant="quiet"
                size="sm"
                // The button is a cell that fills the height of the value row.
                className="h-full min-h-10 w-10 shrink-0 rounded-md text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
                aria-label={isSecretVisible ? hideAriaLabel : revealAriaLabel}
                aria-pressed={isSecretVisible}
                isDisabled={!value}
                onPress={() => setIsSecretVisible((v) => !v)}
              >
                {isSecretVisible ? (
                  <IconEyeOff aria-hidden />
                ) : (
                  <IconEye aria-hidden />
                )}
              </Button>
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-stretch border-l border-border">
          <Button
            type="button"
            variant="quiet"
            size="sm"
            // The button is a cell that fills the height of the value row.
            className={
              copyState === "copied"
                ? "h-full min-h-10 w-11 shrink-0 rounded-md px-0 text-emerald-600 transition-colors hover:bg-emerald-500/10 hover:text-emerald-600 dark:text-emerald-400 dark:hover:text-emerald-400"
                : "h-full min-h-10 w-11 shrink-0 rounded-md px-0 text-primary transition-colors hover:bg-primary/10 hover:text-primary pressed:bg-primary/15"
            }
            aria-label={
              copyState === "copied" ? copiedAriaLabel : copyAriaLabel
            }
            isDisabled={!value}
            onPress={() => void handleCopy()}
          >
            {copyState === "copied" ? (
              <IconCheck className="transition-opacity" aria-hidden />
            ) : (
              <IconCopy className="transition-opacity" aria-hidden />
            )}
          </Button>
        </div>
      </div>
      {copyState === "error" ? (
        <output aria-live="polite" className="block text-xs text-destructive">
          {copyErrorMessage}
        </output>
      ) : null}
    </>
  )
  if (!label) return block
  return (
    <div className="flex flex-col gap-pair">
      <p className="type-label text-foreground">{label}</p>
      {block}
    </div>
  )
}
