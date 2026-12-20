"use client"

import { usePathname } from "fumadocs-core/framework"
import type * as PageTree from "fumadocs-core/page-tree"
import {
  SidebarFolder,
  SidebarFolderContent,
  SidebarFolderLink,
  SidebarFolderTrigger,
  type SidebarComponents,
} from "fumadocs-ui/components/layout/sidebar"
import { useTreePath } from "fumadocs-ui/contexts/tree"
import { DocsLayout } from "fumadocs-ui/layouts/docs"
import Link from "next/link"
import type { ComponentProps, ReactNode } from "react"

import { isSelfHostingPath } from "@/lib/docs-mode"

import { DocsCustomNav, ProductLinks } from "./docs-custom-nav"
import { DocsNavigationKeys } from "./docs-navigation"
import { DocsSidebarModeLinks } from "./docs-sidebar-mode-links"

type DocsModeLayoutProps = {
  children: ReactNode
  docsTree: PageTree.Root
  selfHostingTree: PageTree.Root
  /** The sidebar links the changelog only when it has an entry. */
  showChangelog: boolean
}

function DocsFolder({
  item,
  level,
  children,
}: ComponentProps<SidebarComponents["Folder"]>) {
  const pathname = usePathname()
  const active = useTreePath().includes(item)
  const label = (
    <>
      {item.icon}
      {item.name}
    </>
  )
  return (
    // Fumadocs keeps a manually folded group closed while defaultOpen stays
    // true. Reopen the current page's ancestors when following article links.
    <SidebarFolder
      key={active ? pathname : undefined}
      defaultOpen={level === 1 || active}
    >
      {item.index ? (
        <SidebarFolderLink href={item.index.url} external={item.index.external}>
          {label}
        </SidebarFolderLink>
      ) : (
        <SidebarFolderTrigger>{label}</SidebarFolderTrigger>
      )}
      <SidebarFolderContent>{children}</SidebarFolderContent>
    </SidebarFolder>
  )
}

export function DocsModeLayout({
  children,
  docsTree,
  selfHostingTree,
  showChangelog,
}: DocsModeLayoutProps) {
  const pathname = usePathname()
  const tree = isSelfHostingPath(pathname) ? selfHostingTree : docsTree

  return (
    <DocsLayout
      tree={tree}
      tabMode="auto"
      nav={{
        enabled: true,
        component: <DocsCustomNav />,
      }}
      searchToggle={{
        components: {
          /* Full-width search lives in DocsCustomNav; keep sidebar header uncluttered */
          lg: <span className="hidden" aria-hidden />,
        },
      }}
      sidebar={{
        tabs: false,
        components: { Folder: DocsFolder },
        /* collapse lives in the top nav (SidebarCollapseTrigger); skip rendering
           the in-sidebar duplicate trigger and the CollapsibleControl float */
        collapsible: false,
        footer: (
          <div className="flex flex-col gap-1">
            <ProductLinks />
            <Link
              href="/llms.txt"
              prefetch={false}
              className="px-2 py-1.5 text-xs text-fd-muted-foreground transition-colors hover:text-fd-accent-foreground"
            >
              llms.txt for your agent
            </Link>
          </div>
        ),
        /*
         * SidebarHeader is still rendered (title link + hidden search slot) but
         * adds nothing visible when nav.title is unset. Remove its padding here
         * instead of a global #nd-sidebar > div:first-child selector.
         */
        className:
          "[&>div:first-child]:!min-h-0 [&>div:first-child]:!gap-0 [&>div:first-child]:!p-0",
      }}
      links={[
        {
          type: "custom",
          children: <DocsSidebarModeLinks showChangelog={showChangelog} />,
        },
      ]}
      themeSwitch={{ enabled: false }}
    >
      <DocsNavigationKeys />
      {children}
    </DocsLayout>
  )
}
