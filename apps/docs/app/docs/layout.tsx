import type * as PageTree from "fumadocs-core/page-tree"
import type { ReactNode } from "react"

import { changelogEntries } from "@/lib/changelog"
import { source } from "@/lib/source"

import { DocsModeLayout } from "./components/docs-mode-layout"

function findRootFolder(tree: PageTree.Root, id: string) {
  return tree.children.find(
    (node): node is PageTree.Folder =>
      node.type === "folder" && node.root === true && node.$id === id,
  )
}

function rootOnlyTree(tree: PageTree.Root, id: string): PageTree.Root {
  const root = findRootFolder(tree, id)
  if (!root) throw new Error("Missing docs root " + id)

  return {
    ...tree,
    $id: `${tree.$id ?? "root"}-${id}`,
    name: root.name,
    children: root.children,
    fallback: undefined,
  }
}

const docsTree = rootOnlyTree(source.pageTree, "(guide)")
const selfHostingTree = rootOnlyTree(source.pageTree, "self-hosting")

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsModeLayout
      docsTree={docsTree}
      selfHostingTree={selfHostingTree}
      showChangelog={changelogEntries.length > 0}
    >
      {children}
    </DocsModeLayout>
  )
}
