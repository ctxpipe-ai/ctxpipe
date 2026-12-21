import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query"
import { useRouter, useSearch } from "@tanstack/react-router"
import { useEffect, useRef } from "react"

import type { SideNavLocation } from "@/components/SideNav/sideNavLocation"
import { SideNavRowSkeleton } from "@/components/SideNav/SideNavRowSkeleton"
import {
  sideNavLabelClassName,
  sideNavRowClassName,
} from "@/components/SideNav/sideNavStyles"
import { Button } from "@/components/ui/Button"
import { useSkeletonHold } from "@/components/ui/Skeleton"
import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

import { isLiveRun } from "./conversationStatus"
import { paneSearchForOtherConversation, workspaceSearch } from "./pane"
import {
  conversationGitTreeOptions,
  workspaceConversationOptions,
  workspaceKeys,
} from "./queries"
import type { Workspace } from "./types"
import { WorkspaceConversationRow } from "./WorkspaceConversationRow"

/**
 * The conversations of one Workspace in the side navigation,
 * with a status dot each. The user opens a conversation from it, and loads
 * more when there are more than five.
 */
export function WorkspaceConversationList(props: {
  orgSlug: string
  workspace: Workspace
  navExpanded: boolean
  currentConversationId?: string
  onSelectNav: (next: SideNavLocation) => void
}) {
  const {
    orgSlug,
    workspace,
    navExpanded,
    currentConversationId,
    onSelectNav,
  } = props
  const router = useRouter()
  const currentSearch = useSearch({ strict: false })
  const paneSearch = paneSearchForOtherConversation(currentSearch)
  const queryClient = useQueryClient()
  const prefetchConversation = (conversationId: string) => {
    void queryClient.prefetchQuery(
      workspaceConversationOptions(orgSlug, conversationId, workspace.id),
    )
    void queryClient.prefetchQuery(
      conversationGitTreeOptions(orgSlug, conversationId),
    )
  }
  const query = useInfiniteQuery({
    queryKey: workspaceKeys.conversations(orgSlug, workspace.id),
    queryFn: async ({ pageParam }) => {
      const res = await client[":orgSlug"].api.v1.conversations.$get({
        param: { orgSlug },
        query: {
          workspaceId: workspace.id,
          first: 5,
          ...(pageParam != null &&
            pageParam !== "" && { after: pageParam as string }),
        },
      })
      return readApiJson(res, { message: "Failed to fetch conversations" })
    },
    getNextPageParam: (lastPage) =>
      lastPage.pageInfo.hasNextPage && lastPage.pageInfo.endCursor
        ? lastPage.pageInfo.endCursor
        : undefined,
    initialPageParam: undefined as string | undefined,
    // Refresh the status dots while a chat works, and stop when none does.
    refetchInterval: (current) =>
      current.state.data?.pages.some((page) =>
        page.items.some((item) => isLiveRun(item.lastTurn)),
      )
        ? 3000
        : false,
  })

  const loading = useSkeletonHold(query.isPending)
  const items = query.data?.pages.flatMap((page) => page.items) ?? []

  // After a delete, the next chat (or the previous one, for the last chat)
  // takes focus once the deleted row is gone. Not earlier: until then, the
  // closing delete dialog makes the rest of the page inert, and a focus call
  // does nothing.
  const listRef = useRef<HTMLUListElement>(null)
  const focusAfterDelete = useRef<{ deleted: string; next: string }>(undefined)
  const pages = query.data?.pages
  useEffect(() => {
    const pending = focusAfterDelete.current
    if (
      !pending ||
      pages?.some((page) =>
        page.items.some((item) => item.id === pending.deleted),
      )
    )
      return
    focusAfterDelete.current = undefined
    listRef.current
      ?.querySelector<HTMLElement>(`[data-conversation-id="${pending.next}"]`)
      ?.focus()
  }, [pages])

  // One layout for both states: short label sits in the icon gutter (stays put),
  // full name clips away when the rail collapses.
  return (
    <ul
      ref={listRef}
      className="mt-0.5 mb-0.5 space-y-0.5"
      aria-busy={loading || undefined}
    >
      {loading ? (
        <>
          <li className="sr-only">Loading conversations</li>
          {[0, 1, 2].map((row) => (
            <li key={row}>
              <SideNavRowSkeleton navExpanded={navExpanded} />
            </li>
          ))}
        </>
      ) : items.length === 0 ? (
        <li
          className={[
            sideNavRowClassName({ active: false, interactive: false }),
            "text-muted-foreground",
          ].join(" ")}
        >
          <span className="size-8 shrink-0" />
          <span className={sideNavLabelClassName(navExpanded)}>
            No conversations
          </span>
        </li>
      ) : (
        items.map((item) => (
          <WorkspaceConversationRow
            key={item.id}
            orgSlug={orgSlug}
            workspace={workspace}
            item={item}
            active={currentConversationId === item.id}
            navExpanded={navExpanded}
            href={
              router.buildLocation({
                to: "/$orgSlug/ws/$workspaceSlug/$conversationId",
                params: {
                  orgSlug,
                  workspaceSlug: workspace.slug,
                  conversationId: item.id,
                },
                search:
                  item.id === currentConversationId
                    ? workspaceSearch(currentSearch)
                    : paneSearch,
              }).href
            }
            paneSearch={paneSearch}
            prefetchConversation={prefetchConversation}
            onSelectNav={onSelectNav}
            onDeleted={() => {
              // A refetch can remove the row before the delete answers: then
              // nothing moves focus, as the row is no longer there to lose it.
              if (
                !listRef.current?.querySelector(
                  `[data-conversation-id="${item.id}"]`,
                )
              )
                return
              const index = items.findIndex((other) => other.id === item.id)
              const next = items[index + 1] ?? items[index - 1]
              if (next)
                focusAfterDelete.current = { deleted: item.id, next: next.id }
            }}
          />
        ))
      )}
      {query.hasNextPage ? (
        <li className="mx-1.5 pl-8">
          <Button
            variant="quiet"
            onPress={() => {
              void query.fetchNextPage()
            }}
            // The label sits on the text column of the rows, as a 32px row.
            className={[
              "h-8 cursor-pointer border-0 px-0",
              navExpanded ? "opacity-100" : "pointer-events-none opacity-0",
            ].join(" ")}
          >
            Load more
          </Button>
        </li>
      ) : null}
    </ul>
  )
}
