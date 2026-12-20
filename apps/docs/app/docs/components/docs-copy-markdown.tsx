"use client"

import { buttonVariants } from "fumadocs-ui/components/ui/button"
import { useState } from "react"

import { DocsIcon } from "./docs-icon"

async function readMarkdown(url: string, section?: number) {
  const response = await fetch(url)
  if (
    !response.ok ||
    !response.headers.get("content-type")?.startsWith("text/markdown")
  ) {
    throw new Error("Markdown unavailable")
  }
  const text = await response.text()
  if (!text.startsWith("# ")) throw new Error("Missing page title")
  if (!section) return text
  // MDX headings can contain code or links. Use the outline order and
  // ignore heading examples inside fenced code.
  let fence = ""
  let count = 0
  let start: number | undefined
  for (const match of text.matchAll(/^(?:`{3,}|~{3,}|## )/gm)) {
    const token = match[0]
    if (fence) {
      if (token === fence) fence = ""
    } else if (token !== "## ") {
      fence = token
    } else if (++count === section) {
      start = match.index
    } else if (start !== undefined) {
      return text.slice(start, match.index).trimEnd()
    }
  }
  if (start === undefined) throw new Error("Missing section")
  return text.slice(start)
}

const messages = {
  idle: "",
  copying: "Copying…",
  copied: "Copied",
  linkCopied: "Link copied",
  failed: "Copy failed. Try again.",
}

export function DocsCopyMarkdown({
  markdownUrl,
  section,
}: {
  markdownUrl: string
  section?: { id: string; number: number }
}) {
  const [status, setStatus] = useState<keyof typeof messages>("idle")
  const busy = status === "copying"

  async function copy(link: boolean) {
    setStatus("copying")
    try {
      if (link) {
        await navigator.clipboard.writeText(window.location.href)
      } else if (typeof ClipboardItem !== "undefined") {
        // Start the write during the user gesture, including on Safari.
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/plain": readMarkdown(markdownUrl, section?.number).then(
              (text) => new Blob([text], { type: "text/plain" }),
            ),
          }),
        ])
      } else {
        await navigator.clipboard.writeText(
          await readMarkdown(markdownUrl, section?.number),
        )
      }
      setStatus(link ? "linkCopied" : "copied")
    } catch {
      setStatus("failed")
    }
  }

  const style = buttonVariants({
    color: "secondary",
    size: "sm",
    className: "gap-2 text-fd-muted-foreground",
  })
  return (
    <div className="docs-actions flex flex-wrap items-center gap-2">
      <button
        type="button"
        title={section ? "Copy section" : undefined}
        aria-labelledby={
          section ? `copy-${section.id} ${section.id}` : undefined
        }
        className={style}
        disabled={busy}
        onClick={() => copy(false)}
      >
        <DocsIcon name="copy" />
        <span id={section ? `copy-${section.id}` : undefined}>
          Copy {section ? "section" : "Markdown"}
        </span>
      </button>
      {!section && (
        <button
          className={style}
          disabled={busy}
          type="button"
          onClick={() => copy(true)}
        >
          Copy link
        </button>
      )}
      <output className="text-xs text-fd-muted-foreground">
        {messages[status]}
      </output>
    </div>
  )
}
