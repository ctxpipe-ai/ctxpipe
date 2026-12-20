"use client"

import { usePathname } from "fumadocs-core/framework"
import {
  SidebarFolder,
  SidebarFolderContent,
  SidebarFolderTrigger,
  type SidebarComponents,
} from "fumadocs-ui/components/layout/sidebar"
import { useTreePath } from "fumadocs-ui/contexts/tree"
import { useEffect, useState, type ComponentProps } from "react"

export function DocsFolder({
  item,
  level,
  children,
}: ComponentProps<SidebarComponents["Folder"]>) {
  const pathname = usePathname()
  const active = useTreePath().includes(item)
  const [lastPage, setLastPage] = useState<string>()

  // Fumadocs opens a folder when defaultOpen changes to true. After each
  // visit, reset the flag so the next link can open only its own ancestors.
  const initiallyOpen = level === 1 && lastPage === undefined
  const entered = active && pathname !== lastPage
  useEffect(() => setLastPage(pathname), [pathname])

  return (
    <SidebarFolder defaultOpen={initiallyOpen || entered}>
      <SidebarFolderTrigger>{item.name}</SidebarFolderTrigger>
      <SidebarFolderContent>{children}</SidebarFolderContent>
    </SidebarFolder>
  )
}
