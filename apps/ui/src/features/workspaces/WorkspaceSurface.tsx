import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query"
import { useNavigate, useRouterState, useSearch } from "@tanstack/react-router"
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"

import { useSideNavLocation } from "@/components/ShellLayoutContext"
import { parseSideNavLocation } from "@/components/SideNav/sideNavLocation"
import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SkeletonRegion, SkeletonSuspense } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { chatDraftKey, writeChatDraft } from "@/features/chat/chat-draft"
import { pollWhileOk } from "@/lib/api-result"
import { useHyperDxScreenError } from "@/providers/HyperDxProvider"

import { conversationErrorReason } from "./conversationPublish"
import {
  closeFileTab,
  type FileTabSession,
  pinFile,
  previewFile,
  seedFileTabSession,
  tabsIncludingPanePath,
} from "./fileTabs"
import {
  landingPane,
  type ParsedPane,
  paneSearchForOtherConversation,
  serializePane,
  visiblePane,
} from "./pane"
import {
  WRITE_ACCESS_POLL_MS,
  WRITE_CHECK_POLL_CAP_MS,
  workspaceHydrateView,
  workspacePrepareNeedsPoll,
  workspaceProjectionReady,
  writeAccessCanReturn,
  writeCheckInFlight,
} from "./projection"
import {
  touchWorkspace,
  workspaceDetailOptions,
  workspaceKeys,
} from "./queries"
import type { WorkspaceDetail } from "./types"
import { useWorkspaceConversationPublish } from "./useWorkspaceConversationPublish"
import { conversationTitleFromList, WorkspaceChat } from "./WorkspaceChat"
import { WorkspaceChatChrome } from "./WorkspaceChatChrome"
import { workspaceChatColumnClassName } from "./workspaceChrome"
import {
  WorkspaceHydrateFailedBody,
  WorkspaceHydrateProgress,
} from "./WorkspaceHydrateProgress"
import { WorkspacePane, WorkspacePaneTriggers } from "./WorkspacePane"
import { WorkspaceQueryErrorBoundary } from "./WorkspaceQueryErrorBoundary"
import { WorkspaceSurfaceSkeleton } from "./workspaceSkeletons"
import { WriteCheckStallContext } from "./writeCheckStall"

/**
 * The Workspace page: the chat and the tools pane. While ctxpipe prepares
 * the Workspace, it shows the preparation progress, or why it failed.
 */
export function WorkspaceSurface(props: {
  orgSlug: string
  workspaceSlug: string
  conversationId?: string
  paneParam?: string
  /** How long a running write-access check is polled. Stories shorten it. */
  writeCheckPollCapMs?: number
}) {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  })
  const urlConversationId =
    parseSideNavLocation(pathname, props.orgSlug).conversationId ??
    props.conversationId
  const nav = useSideNavLocation()
  const conversationId =
    nav.primary === "workspace" &&
    nav.orgSlug === props.orgSlug &&
    nav.workspaceSlug === props.workspaceSlug
      ? nav.conversationId
      : urlConversationId
  return (
    <SkeletonRegion>
      <WorkspaceQueryErrorBoundary>
        <SkeletonSuspense
          fallback={
            <WorkspaceSurfaceSkeleton
              paneOpen={landingPane(props.paneParam) != null}
            />
          }
        >
          <WorkspaceSurfaceReady
            orgSlug={props.orgSlug}
            workspaceSlug={props.workspaceSlug}
            conversationId={conversationId}
            paneParam={props.paneParam}
            writeCheckPollCapMs={props.writeCheckPollCapMs}
          />
        </SkeletonSuspense>
      </WorkspaceQueryErrorBoundary>
    </SkeletonRegion>
  )
}

/**
 * The cause and the next step for a pane or chat column error. A known
 * backend code gets its text; an unknown code never shows as it is.
 */
function workspacePaneErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message.trim() : ""
  if (!raw) return "Try again in a moment."
  const reason = conversationErrorReason(raw)
  if (reason) return reason
  if (/^[a-z]+(_[a-z]+)+$/.test(raw))
    return "ctxpipe could not load this. Try again. If the error stays, reload the page."
  return raw
}

function WorkspaceColumnError(props: {
  title: string
  error: unknown
  reset: () => void
}) {
  const message = workspacePaneErrorText(props.error)
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-10">
      <div className="w-full max-w-sm">
        <InlineAlert
          variant="error"
          title={props.title}
          actions={
            <Button variant="secondary" onPress={props.reset}>
              Try again
            </Button>
          }
        >
          {message}
        </InlineAlert>
      </div>
    </div>
  )
}

function WorkspacePrepareFailedLayout(props: {
  orgSlug: string
  workspace: WorkspaceDetail
}) {
  const { orgSlug, workspace } = props
  const [pane, setPane] = useState<ParsedPane>({ kind: "settings" })
  const [paneCollapsed, setPaneCollapsed] = useState(false)
  const [paneWidth, setPaneWidth] = useState<number | null>(null)
  const [maximized, setMaximized] = useState(false)
  const paneOpen = !paneCollapsed

  return (
    <div className="flex h-svh min-h-0 min-w-0" data-workspace-surface="">
      <div
        className={workspaceChatColumnClassName({ maximized, paneOpen })}
        inert={maximized}
      >
        <WorkspaceChatChrome
          workspace={workspace}
          title={workspace.displayName}
          headerExtra={
            paneOpen ? null : (
              <WorkspacePaneTriggers
                orgSlug={orgSlug}
                workspace={workspace}
                onOpen={(next) => {
                  setPane(next)
                  setPaneCollapsed(false)
                }}
              />
            )
          }
          onOpenSettings={() => {
            setPane({ kind: "settings" })
            setPaneCollapsed(false)
          }}
        >
          <div className="flex min-h-0 flex-1 items-center justify-center px-8 py-12">
            <WorkspaceHydrateFailedBody
              orgSlug={orgSlug}
              workspace={workspace}
            />
          </div>
        </WorkspaceChatChrome>
      </div>
      {paneOpen ? (
        <WorkspacePane
          orgSlug={orgSlug}
          workspace={workspace}
          pane={pane}
          fileTabs={[]}
          previewPath={null}
          treeCollapsed
          maximized={maximized}
          width={paneWidth}
          conversationTitle={workspace.displayName}
          onPane={setPane}
          onClose={() => {
            setMaximized(false)
            setPaneCollapsed(true)
          }}
          onToggleMaximize={() => setMaximized((value) => !value)}
          onRestoreConversation={() => {
            setMaximized(false)
            if (
              typeof window !== "undefined" &&
              window.matchMedia("(max-width: 1023px)").matches
            ) {
              setPaneCollapsed(true)
            }
          }}
          onResize={setPaneWidth}
          onPreviewFile={() => {}}
          onPinFile={() => {}}
          onCloseFileTab={() => {}}
          onCloseActiveFile={() => {}}
          onToggleTree={() => {}}
        />
      ) : null}
    </div>
  )
}

function WorkspaceSurfaceReady(props: {
  orgSlug: string
  workspaceSlug: string
  conversationId?: string
  paneParam?: string
  writeCheckPollCapMs?: number
}) {
  const { orgSlug, workspaceSlug, conversationId } = props
  const writeCheckPollCapMs =
    props.writeCheckPollCapMs ?? WRITE_CHECK_POLL_CAP_MS
  const [checkEpoch, setCheckEpoch] = useState(0)
  const [writeCheckStalled, setWriteCheckStalled] = useState(false)
  const stalledRef = useRef(false)
  stalledRef.current = writeCheckStalled
  const search = useSearch({ strict: false }) as { pane?: string }
  const paneParam =
    typeof search.pane === "string" ? search.pane : props.paneParam
  const queryClient = useQueryClient()
  const { data: workspace } = useSuspenseQuery({
    ...workspaceDetailOptions(orgSlug, workspaceSlug),
    refetchInterval: (query) => {
      const data = query.state.data
      if (!data) return false
      const slow = pollWhileOk(WRITE_ACCESS_POLL_MS)(query)
      if (stalledRef.current && writeCheckInFlight(data)) return slow
      if (workspacePrepareNeedsPoll(data)) return pollWhileOk(2000)(query)
      return writeAccessCanReturn(data) ? slow : false
    },
  })
  const stall = {
    stalled: writeCheckStalled,
    restart: useCallback(() => setCheckEpoch((n) => n + 1), []),
  }
  const writeChecking = writeCheckInFlight(workspace ?? {})
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- checkEpoch restarts the timer
  useEffect(() => {
    setWriteCheckStalled(false)
    if (!writeChecking) return
    // "Check again" bumps checkEpoch, which restarts this timer.
    const timer = setTimeout(
      () => setWriteCheckStalled(true),
      writeCheckPollCapMs,
    )
    return () => clearTimeout(timer)
  }, [writeChecking, checkEpoch, writeCheckPollCapMs])

  useEffect(() => {
    // The touch records the last-used Workspace, and tries the index of a
    // linked repository that lost access again ("then refresh"). After a slug
    // rename the old slug can answer 404, and that must not become an
    // uncaught error.
    touchWorkspace(orgSlug, workspaceSlug).then(
      () => {
        void queryClient.invalidateQueries({
          queryKey: workspaceKeys.list(orgSlug),
        })
      },
      () => {},
    )
  }, [orgSlug, workspaceSlug, queryClient])
  useHyperDxScreenError(workspace === null ? "workspace_not_found" : null)

  if (workspace === null) {
    return (
      <main className="mx-auto max-w-lg px-6 py-16">
        <TitleBlock
          size="page"
          title="Workspace not found"
          description="That slug is not used in this organization. Changing a slug replaces the URL; the old slug is not kept as an alias."
        />
      </main>
    )
  }

  if (!workspaceProjectionReady(workspace)) {
    if (workspaceHydrateView(workspace) === "failed") {
      return (
        <WorkspacePrepareFailedLayout orgSlug={orgSlug} workspace={workspace} />
      )
    }
    return <WorkspaceHydrateProgress orgSlug={orgSlug} workspace={workspace} />
  }

  return (
    <WriteCheckStallContext.Provider value={stall}>
      <WorkspaceSurfaceSession
        key={`${orgSlug}/${workspaceSlug}`}
        orgSlug={orgSlug}
        workspaceSlug={workspaceSlug}
        workspace={workspace}
        conversationId={conversationId}
        paneParam={paneParam}
      />
    </WriteCheckStallContext.Provider>
  )
}

function WorkspaceSurfaceSession(props: {
  orgSlug: string
  workspaceSlug: string
  workspace: WorkspaceDetail
  conversationId?: string
  paneParam?: string
}) {
  const { orgSlug, workspaceSlug, workspace, conversationId, paneParam } = props
  const navigate = useNavigate()
  const initialPane = landingPane(paneParam)
  const [shownPane, setShownPane] = useState<ParsedPane | null>(initialPane)
  const [maximized, setMaximized] = useState(false)
  const [paneWidth, setPaneWidth] = useState<number | null>(null)
  const [treeCollapsed, setTreeCollapsed] = useState(false)
  const [paneCollapsed, setPaneCollapsed] = useState(initialPane == null)
  const [fileTabs, setFileTabs] = useState<FileTabSession>({
    tabs: [],
    previewPath: null,
  })

  // The pane header shows the title when the conversation column is hidden.
  // Read it from the cached conversation list (the side nav loads it), and
  // render again when the cache changes. No query observer: an observer on
  // the key of the list would change the options of its infinite query.
  const queryClient = useQueryClient()
  const listedTitleSnapshot = () =>
    conversationId
      ? conversationTitleFromList(
          queryClient,
          orgSlug,
          workspace.id,
          conversationId,
        )?.trim()
      : undefined
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  )
  const listedTitle = useSyncExternalStore(
    subscribe,
    listedTitleSnapshot,
    listedTitleSnapshot,
  )
  const conversationTitle = listedTitle || "New conversation"
  const fileFromPane = shownPane?.kind === "file" ? shownPane.path : null
  const openFileTabs = tabsIncludingPanePath(fileTabs.tabs, fileFromPane)

  useEffect(() => {
    const pane = landingPane(paneParam)
    setShownPane(pane)
    setPaneCollapsed(pane == null)
  }, [paneParam])

  const navigatePaneSearch = (next: ParsedPane | null) => {
    void navigate({
      to: conversationId
        ? "/$orgSlug/ws/$workspaceSlug/$conversationId"
        : "/$orgSlug/ws/$workspaceSlug",
      params: conversationId
        ? { orgSlug, workspaceSlug, conversationId }
        : { orgSlug, workspaceSlug },
      search: (prev) => {
        const pane = next ? serializePane(next) : undefined
        if (prev.pane === pane) return prev
        return { ...prev, pane }
      },
      replace: true,
    })
  }

  const setPane = (next: ParsedPane | null, tabs = fileTabs) => {
    const pane = next ? visiblePane(next) : null
    setShownPane(pane)
    setPaneCollapsed(pane == null)
    setFileTabs(tabs)
    navigatePaneSearch(pane)
  }

  return (
    <WorkspaceSurfaceLayout
      orgSlug={orgSlug}
      workspace={workspace}
      conversationId={conversationId}
      conversationTitle={conversationTitle}
      shownPane={shownPane}
      maximized={maximized}
      paneWidth={paneWidth}
      treeCollapsed={treeCollapsed}
      paneCollapsed={paneCollapsed}
      fileTabs={openFileTabs}
      previewPath={fileTabs.previewPath}
      fileTabSession={fileTabs}
      setMaximized={setMaximized}
      setPaneWidth={setPaneWidth}
      setTreeCollapsed={setTreeCollapsed}
      setFileTabs={setFileTabs}
      setPane={setPane}
    />
  )
}

function WorkspaceSurfaceLayout(props: {
  orgSlug: string
  workspace: WorkspaceDetail
  conversationId?: string
  conversationTitle: string
  shownPane: ParsedPane | null
  maximized: boolean
  paneWidth: number | null
  treeCollapsed: boolean
  paneCollapsed: boolean
  fileTabs: string[]
  previewPath: string | null
  fileTabSession: FileTabSession
  setMaximized: React.Dispatch<React.SetStateAction<boolean>>
  setPaneWidth: React.Dispatch<React.SetStateAction<number | null>>
  setTreeCollapsed: React.Dispatch<React.SetStateAction<boolean>>
  setFileTabs: React.Dispatch<React.SetStateAction<FileTabSession>>
  setPane: (next: ParsedPane | null, tabs?: FileTabSession) => void
}) {
  return <WorkspaceSurfaceColumns {...props} />
}

function WorkspaceSurfaceColumns(props: {
  orgSlug: string
  workspace: WorkspaceDetail
  conversationId?: string
  conversationTitle: string
  shownPane: ParsedPane | null
  maximized: boolean
  paneWidth: number | null
  treeCollapsed: boolean
  paneCollapsed: boolean
  fileTabs: string[]
  previewPath: string | null
  fileTabSession: FileTabSession
  setMaximized: React.Dispatch<React.SetStateAction<boolean>>
  setPaneWidth: React.Dispatch<React.SetStateAction<number | null>>
  setTreeCollapsed: React.Dispatch<React.SetStateAction<boolean>>
  setFileTabs: React.Dispatch<React.SetStateAction<FileTabSession>>
  setPane: (next: ParsedPane | null, tabs?: FileTabSession) => void
}) {
  const {
    orgSlug,
    workspace,
    conversationId,
    conversationTitle,
    shownPane,
    maximized,
    paneWidth,
    treeCollapsed,
    paneCollapsed,
    fileTabs,
    previewPath,
    fileTabSession,
    setMaximized,
    setPaneWidth,
    setTreeCollapsed,
    setFileTabs,
    setPane,
  } = props

  const paneOpen = shownPane != null && !paneCollapsed
  const panePath = shownPane?.kind === "file" ? shownPane.path : null
  const navigate = useNavigate()
  // A new value mounts a new composer, which reads the draft again.
  const [composeRound, setComposeRound] = useState(0)

  /** Opens a new conversation with the prompt in the composer, not sent. */
  const fixWithAgent = (prompt: string) => {
    writeChatDraft(chatDraftKey(orgSlug, workspace.id), prompt)
    setComposeRound((round) => round + 1)
    setMaximized(false)
    void navigate({
      to: "/$orgSlug/ws/$workspaceSlug",
      params: { orgSlug, workspaceSlug: workspace.slug },
      search: (prev) => paneSearchForOtherConversation(prev),
    })
  }
  const publish = useWorkspaceConversationPublish({
    orgSlug,
    workspaceId: workspace.id,
    conversationId,
  })

  const collapsePane = () => {
    const nextTabs = seedFileTabSession(fileTabSession, panePath)
    setMaximized(false)
    setFileTabs(nextTabs)
    setPane(null, nextTabs)
  }

  const openFile = (path: string, pin: boolean) => {
    const seeded = seedFileTabSession(fileTabSession, panePath)
    const nextTabs = pin ? pinFile(seeded, path) : previewFile(seeded, path)
    setFileTabs(nextTabs)
    setPane({ kind: "file", path }, nextTabs)
  }

  return (
    <div className="flex h-svh min-h-0 min-w-0" data-workspace-surface="">
      {/*
        Column visibility is CSS:
        - maximized → hide chat
        - pane open below lg → hide chat (single column)
        - otherwise show chat
      */}
      <div
        className={workspaceChatColumnClassName({ maximized, paneOpen })}
        inert={maximized}
      >
        <WorkspaceQueryErrorBoundary
          fallback={(error, reset) => (
            <WorkspaceColumnError
              title="Could not load conversation"
              error={error}
              reset={reset}
            />
          )}
        >
          <WorkspaceChat
            orgSlug={orgSlug}
            workspace={workspace}
            conversationId={conversationId}
            composeRound={composeRound}
            onOpenPane={(next) => setPane(next)}
            publish={publish}
            headerExtra={
              paneOpen ? null : (
                <WorkspacePaneTriggers
                  orgSlug={orgSlug}
                  workspace={workspace}
                  conversationId={conversationId}
                  onOpen={(next) => setPane(next)}
                  onExpand={
                    fileTabs.length > 0
                      ? () => {
                          setPane(
                            shownPane ?? { kind: "files" },
                            fileTabSession,
                          )
                        }
                      : undefined
                  }
                />
              )
            }
          />
        </WorkspaceQueryErrorBoundary>
      </div>
      {paneOpen && shownPane ? (
        <WorkspaceQueryErrorBoundary
          fallback={(error, reset) => (
            <WorkspaceColumnError
              title="Could not load pane"
              error={error}
              reset={reset}
            />
          )}
        >
          <WorkspacePane
            orgSlug={orgSlug}
            workspace={workspace}
            conversationId={conversationId}
            pane={shownPane}
            fileTabs={fileTabs}
            previewPath={previewPath}
            treeCollapsed={treeCollapsed}
            maximized={maximized}
            width={paneWidth}
            conversationTitle={conversationTitle}
            cta={publish?.chrome}
            onPane={(next) => setPane(next)}
            onFixWithAgent={fixWithAgent}
            onClose={collapsePane}
            onToggleMaximize={() => setMaximized((value) => !value)}
            onRestoreConversation={() => {
              setMaximized(false)
              // Below lg the tools pane owns the viewport — restore means hide it.
              if (
                typeof window !== "undefined" &&
                window.matchMedia("(max-width: 1023px)").matches
              ) {
                collapsePane()
              }
            }}
            onResize={setPaneWidth}
            onPreviewFile={(path) => openFile(path, false)}
            onPinFile={(path) => openFile(path, true)}
            onCloseFileTab={(path) => {
              const nextTabs = closeFileTab(fileTabSession, path)
              setFileTabs(nextTabs)
              if (shownPane.kind === "file" && shownPane.path === path) {
                setPane({ kind: "files" }, nextTabs)
              }
            }}
            onCloseActiveFile={() => {
              if (shownPane.kind === "file") {
                const nextTabs = closeFileTab(fileTabSession, shownPane.path)
                setFileTabs(nextTabs)
                setPane({ kind: "files" }, nextTabs)
              }
            }}
            onToggleTree={() => setTreeCollapsed((value) => !value)}
          />
        </WorkspaceQueryErrorBoundary>
      ) : null}
    </div>
  )
}
