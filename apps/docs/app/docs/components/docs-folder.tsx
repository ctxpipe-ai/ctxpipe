"use client"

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
  const active = useTreePath().includes(item)
  const [initiallyOpen, setInitiallyOpen] = useState(level === 1)

  // Fumadocs opens a folder when defaultOpen changes to true. After the
  // first render, open it only when a reader enters this branch.
  useEffect(() => setInitiallyOpen(false), [])

  return (
    <SidebarFolder defaultOpen={initiallyOpen || active}>
      <SidebarFolderTrigger>{item.name}</SidebarFolderTrigger>
      <SidebarFolderContent>{children}</SidebarFolderContent>
    </SidebarFolder>
  )
}
