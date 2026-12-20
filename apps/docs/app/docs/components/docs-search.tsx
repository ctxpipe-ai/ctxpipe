"use client"

import type { SortedResult } from "fumadocs-core/search"
import { useDocsSearch } from "fumadocs-core/search/client"
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps,
} from "fumadocs-ui/components/dialog/search"
import { usePathname } from "next/navigation"
import { useState } from "react"

import { isSelfHostingPath } from "@/lib/docs-mode"

// Fumadocs returns a page followed by the matching sections. Keep them together.
function rankPages(hits: SortedResult[], search: string, operator: boolean) {
  const term = search.trim().toLowerCase()

  const groups: { score: number; items: SortedResult[] }[] = []
  for (const hit of hits) {
    if (hit.type === "page") {
      const selfHosted = isSelfHostingPath(hit.url)
      const title = hit.content.toLowerCase()
      const score =
        title === term || title === `${term} connector`
          ? 8
          : title.includes(term)
            ? 4
            : 0
      groups.push({
        score: score + Number(selfHosted === operator),
        items: [
          { ...hit, breadcrumbs: [selfHosted ? "Self-host" : "Use ctxpipe"] },
        ],
      })
    } else {
      const group = groups.at(-1)
      if (!group) continue
      if (hit.type === "heading" && hit.content.toLowerCase().includes(term)) {
        group.score = Math.max(
          group.score,
          (hit.content.toLowerCase() === term ? 3 : 2) +
            Number(isSelfHostingPath(hit.url) === operator),
        )
        group.items.splice(1, 0, hit)
      } else {
        group.items.push(hit)
      }
    }
  }
  return groups
    .sort((a, b) => b.score - a.score)
    .flatMap((group) => group.items)
}

export function DocsSearch(props: SharedProps) {
  const [attempt, retry] = useState(0)
  const { search, setSearch, query } = useDocsSearch({
    type: "fetch",
    api: `/api/search?attempt=${attempt}`,
  })
  const operator = isSelfHostingPath(usePathname())
  const failed = Boolean(query.error) && !query.isLoading
  return (
    <SearchDialog
      {...props}
      search={search}
      onSearchChange={setSearch}
      isLoading={query.isLoading}
    >
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        {failed && (
          <div
            className="flex items-center justify-between gap-3 p-4"
            role="alert"
          >
            Search is unavailable.
            <button
              type="button"
              className="text-fd-primary underline"
              onClick={() => retry((n) => n + 1)}
            >
              Retry
            </button>
          </div>
        )}
        <SearchDialogList
          items={
            failed || query.data === "empty" || !query.data
              ? [
                  {
                    id: "start",
                    type: "page",
                    url: "/docs/getting-started",
                    content: "Get started",
                  },
                  {
                    id: "agent",
                    type: "page",
                    url: "/docs/mcp/mcp-docs",
                    content: "Connect your agent",
                  },
                  {
                    id: "memory",
                    type: "page",
                    url: "/docs/mcp/local-memory",
                    content: "Local memory in Git",
                  },
                  {
                    id: "self",
                    type: "page",
                    url: "/docs/self-hosting",
                    content: "Self-host ctxpipe",
                  },
                ]
              : rankPages(query.data, search, operator)
          }
        />
      </SearchDialogContent>
    </SearchDialog>
  )
}
