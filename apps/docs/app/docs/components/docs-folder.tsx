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
  const path = useTreePath()
  const branch = path.findLast((node) => node.type === "folder") ?? null
  const [previousBranch, setPreviousBranch] = useState<typeof branch>()

  // Show the first two levels on arrival. A link to a different folder
  // opens its ancestors. A link to a sibling page keeps the reader's folds.
  const initiallyOpen = previousBranch === undefined && level === 1
  const entered = branch !== previousBranch && path.includes(item)
  useEffect(() => setPreviousBranch(branch), [branch])

  return (
    <SidebarFolder defaultOpen={initiallyOpen || entered}>
      <SidebarFolderTrigger>{item.name}</SidebarFolderTrigger>
      <SidebarFolderContent>{children}</SidebarFolderContent>
    </SidebarFolder>
  )
}
