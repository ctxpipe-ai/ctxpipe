"use client"

import { usePathname } from "fumadocs-core/framework"
import Link from "fumadocs-core/link"
import { FileText, Folder, Star } from "fumadocs-ui/internal/icons"
import { cn } from "fumadocs-ui/utils/cn"
import type { CSSProperties, ReactNode } from "react"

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

function ModeLink({
  href,
  active,
  icon,
  children,
}: {
  href: string
  active: boolean
  icon: ReactNode
  children: ReactNode
}) {
  return (
    <Link
      href={href}
      data-active={active}
      className={cn(
        row,
        active
          ? "font-medium text-fd-primary"
          : "text-fd-muted-foreground transition-colors hover:bg-fd-accent/50 hover:text-fd-accent-foreground/80",
      )}
    >
      {icon}
      <span>{children}</span>
    </Link>
  )
}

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
        /* Center the rows in the band between the chrome above and the tree below */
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
        <ModeLink href="/" active={docsActive} icon={<FileText />}>
          Docs
        </ModeLink>
        <ModeLink
          href="/docs/self-hosting"
          active={selfHostingActive}
          icon={<Folder />}
        >
          Self hosting
        </ModeLink>
        {showChangelog ? (
          <ModeLink href="/changelog" active={changelogActive} icon={<Star />}>
            Changelog
          </ModeLink>
        ) : null}
      </div>
      <div className="min-h-0" aria-hidden />
    </div>
  )
}
