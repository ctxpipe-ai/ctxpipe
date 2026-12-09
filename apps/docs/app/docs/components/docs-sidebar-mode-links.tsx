"use client"

import { usePathname } from "fumadocs-core/framework"
import Link from "fumadocs-core/link"
import { FileText, Folder, Star } from "fumadocs-ui/internal/icons"
import { cn } from "fumadocs-ui/utils/cn"
import type { CSSProperties } from "react"

function normalisePathname(pathname: string) {
  return pathname.endsWith("/") && pathname !== "/"
    ? pathname.slice(0, -1)
    : pathname || "/"
}

function isDocsPath(pathname: string) {
  const p = normalisePathname(pathname)
  return p === "/" || p === "/docs" || p.startsWith("/docs/")
}

function isChangelogPath(pathname: string) {
  const p = normalisePathname(pathname)
  return p === "/changelog" || p.startsWith("/changelog/")
}

function isSelfHostingPath(pathname: string) {
  const p = normalisePathname(pathname)
  return p === "/docs/self-hosting" || p.startsWith("/docs/self-hosting/")
}

const row = cn(
  "relative flex flex-row items-center gap-2 rounded-none p-2 ps-(--sidebar-item-offset) text-start",
  "[overflow-wrap:anywhere] [&_svg]:size-4 [&_svg]:shrink-0",
)

export function DocsSidebarModeLinks({
  showChangelog,
}: {
  showChangelog: boolean
}) {
  const pathname = usePathname()
  const selfHostingActive = isSelfHostingPath(pathname)
  const changelogActive = isChangelogPath(pathname)
  const docsActive = isDocsPath(pathname) && !selfHostingActive

  return (
    <div
      className={cn(
        "docs-mode-links mb-3 min-h-28 border-b border-fd-border",
        /* Center the two rows in the band between the chrome above and the tree below */
        "grid grid-rows-[1fr_auto_1fr]",
      )}
      style={
        {
          "--sidebar-item-offset": "calc(var(--spacing) * 2)",
        } as CSSProperties
      }
    >
      <div className="min-h-0" aria-hidden />
      <div className="flex flex-col gap-2 py-1">
        <Link
          href="/"
          data-active={docsActive}
          className={cn(
            row,
            docsActive
              ? "font-medium text-fd-primary"
              : "text-fd-muted-foreground transition-colors hover:bg-fd-accent/50 hover:text-fd-accent-foreground/80",
          )}
        >
          <FileText />
          <span>Docs</span>
        </Link>
        <Link
          href="/docs/self-hosting"
          data-active={selfHostingActive}
          className={cn(
            row,
            selfHostingActive
              ? "font-medium text-fd-primary"
              : "text-fd-muted-foreground transition-colors hover:bg-fd-accent/50 hover:text-fd-accent-foreground/80",
          )}
        >
          <Folder />
          <span>Self hosting</span>
        </Link>
        {showChangelog ? (
          <Link
            href="/changelog"
            data-active={changelogActive}
            className={cn(
              row,
              changelogActive
                ? "font-medium text-fd-primary"
                : "text-fd-muted-foreground transition-colors hover:bg-fd-accent/50 hover:text-fd-accent-foreground/80",
            )}
          >
            <Star />
            <span>Changelog</span>
          </Link>
        ) : null}
      </div>
      <div className="min-h-0" aria-hidden />
    </div>
  )
}
