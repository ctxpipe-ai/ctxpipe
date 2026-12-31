import { Graph, type GraphConfig } from "@cosmos.gl/graph"
import { IconHelp } from "@tabler/icons-react"
import {
  forwardRef,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { cn } from "@/lib/utils"

import { activityBuckets } from "./activity-buckets"
import { FloatingPanel } from "./FloatingPanel"
import { buildGraphData, type GraphKind, startPositions } from "./graph-data"
import { graphHighlight, type TimeRange } from "./graph-highlight"
import { createGraphLabelLayer } from "./graph-label-layer"
import { GraphLegends } from "./GraphLegends"
import { GraphWaitState } from "./GraphWaitState"
import { focusFitCoordinates } from "./knowledgeGraphFocusFit"
import { LassoOverlay } from "./LassoOverlay"
import { ObservationTimeline } from "./ObservationTimeline"
import { LINK_BASE, PAGE_BG } from "./theme"
import { firstPlaybackRange, nextPlaybackRange } from "./timeline-range"

export type KnowledgeGraphCosmographCanvasHandle = {
  fitView: () => void
  fitToIds: (ids: string[], options?: FitToIdsOptions) => void
  focusNode: (id: string) => void
  /** Zoom so the node and its 1-hop neighbors fit the viewport — contextual
   * framing for deep-link landings, unlike `focusNode` which over-zooms. */
  focusNeighborhood: (id: string) => void
  selectPoints: (ids: string[]) => void
  /** Focus points plus their 1-hop neighbors; used to keep incident edges
   * visually bright while preserving the caller's smaller focus list. */
  selectPointsWithAdjacentEdges: (ids: string[]) => void
  /** Node + its 1-hop neighbors; others dim. */
  selectNeighborhood: (id: string) => void
  unselectAll: () => void
  clearSelectionFilters: () => void
}

type GraphPointRow = {
  id: string
  label: string
  kind: string
  summary: string
  degree: number
}

export type GraphLinkRow = {
  source: string
  target: string
  predicate: string
  confidence: number | null
  lastObservedAt: string
  lastObservedAtMs: number | null
}

export type KnowledgeGraphSelectionEvent =
  | {
      source: "lasso"
      nodeIds: string[]
    }
  | {
      source: "timeline"
      range: { from: number; to: number }
    }

type FitToIdsOptions = {
  padding?: number
  strategy?: "all" | "robust"
}

type KnowledgeGraphCosmographCanvasProps = {
  points: GraphPointRow[]
  links: GraphLinkRow[]
  centerControls?: ReactNode
  footerMetadata?: ReactNode
  /** Opens or closes the tips panel; renders a third rail under zoom. */
  onTips?: () => void
  tipsActive?: boolean
  tipsPanel?: ReactNode
  /** Dims the search and the timeline, so the open node drawer is the focused
   * layer. */
  drawerOpen?: boolean
  /** `null` when the click missed a point. */
  onPointClick: (id: string | null) => void
  onBackgroundClick: () => void
  onSelectionChange: (selection: KnowledgeGraphSelectionEvent | null) => void
}

/** The points that the user or the page selected. */
type PointSelection = {
  indices: number[]
  /** Select the neighbors of the points too. */
  withNeighbors: boolean
  /** The point with the focus ring. */
  focus?: number
  /** From the lasso: the page then lists these points. */
  isLasso?: boolean
}

const REVEAL_AFTER_FIT_MS = 80
const REVEAL_AFTER_REBUILD_MS = 250
const FOCUS_FIT_PADDING = 0.12
const VIEW_FIT_PADDING = 0.15
/**
 * Camera moves help the user follow a node, so they animate, but for 250 ms
 * at most (DESIGN.md "Motion").
 */
const CAMERA_MOVE_MS = 250
const INITIAL_EXTENTS_FIT_PADDING = 0.1
const GRAPH_SIMULATION_RESTART_ALPHA = 0.35
const INITIAL_SIMULATION_AUTO_SETTLE_MS = 7000
const TIMELINE_BAR_COUNT = 180
const GRAPH_SIMULATION_PRESET = {
  simulationDecay: 1800,
  simulationGravity: 0.46,
  simulationRepulsion: 1.32,
  simulationLinkSpring: 0.08,
  simulationLinkDistance: 2,
  simulationFriction: 0.77,
  simulationCluster: 0.1,
} satisfies GraphConfig

/**
 * The canvas of the knowledge graph, with its tools, search, legends and
 * timeline. The engine (cosmos.gl) does the layout and draws the graph. The
 * first moments of the layout are hidden. The graph shows while it still moves,
 * so the user sees how it settles.
 */
export const KnowledgeGraphCosmographCanvas = forwardRef<
  KnowledgeGraphCosmographCanvasHandle,
  KnowledgeGraphCosmographCanvasProps
>(function KnowledgeGraphCosmographCanvas(
  {
    points,
    links,
    centerControls,
    footerMetadata,
    onTips,
    tipsActive = false,
    tipsPanel,
    drawerOpen = false,
    onPointClick,
    onBackgroundClick,
    onSelectionChange,
  },
  ref,
) {
  const graphHostRef = useRef<HTMLDivElement>(null)
  const graphRef = useRef<Graph | null>(null)
  const labelsRef = useRef<ReturnType<typeof createGraphLabelLayer> | null>(
    null,
  )
  const [stage, setStage] = useState<
    "preparing" | "layout" | "revealed" | "error"
  >("preparing")
  const [prepError, setPrepError] = useState<string | null>(null)
  const isSettled = stage === "revealed"
  const [isSimulationRunning, setIsSimulationRunning] = useState(false)
  const [isLassoActive, setIsLassoActive] = useState(false)
  const [timeRange, setTimeRange] = useState<TimeRange | null>(null)
  const [isTimelinePlaying, setIsTimelinePlaying] = useState(false)
  // The engine draws with WebGL 2. Check on the client only, so that the
  // server render and the first client render agree.
  const [hasWebgl, setHasWebgl] = useState<boolean | null>(null)
  useEffect(() => {
    const probe = document.createElement("canvas").getContext("webgl2")
    setHasWebgl(probe !== null)
    // Give the probe context back; browsers allow only a few at a time.
    probe?.getExtension("WEBGL_lose_context")?.loseContext()
  }, [])
  const manualSimulationControlRef = useRef(false)
  const selectionRef = useRef<PointSelection | null>(null)
  const timeRangeRef = useRef<TimeRange | null>(null)
  const lastPositionsRef = useRef(new Map<string, [number, number]>())
  const onPointClickRef = useRef(onPointClick)
  const onBackgroundClickRef = useRef(onBackgroundClick)
  const onSelectionChangeRef = useRef(onSelectionChange)
  onPointClickRef.current = onPointClick
  onBackgroundClickRef.current = onBackgroundClick
  onSelectionChangeRef.current = onSelectionChange

  const data = useMemo(() => buildGraphData(points, links), [points, links])

  const history = useMemo(
    () =>
      activityBuckets(
        data.linkTimes.filter((time) => time !== null),
        {
          minBuckets: TIMELINE_BAR_COUNT,
          maxBuckets: TIMELINE_BAR_COUNT,
          minSpan: 1,
        },
      ),
    [data],
  )
  const historyRange = useMemo(
    () => history && { from: history.rangeStart, to: history.rangeEnd },
    [history],
  )

  const selectedIndices = useCallback((): number[] | null => {
    const selection = selectionRef.current
    if (!selection) return null
    const neighbors = selection.withNeighbors
      ? (graphRef.current?.getNeighboringPointIndices(selection.indices) ?? [])
      : []
    return [...new Set([...selection.indices, ...neighbors])]
  }, [])

  /** Shows the selection and the time range on the canvas and in the labels. */
  const applyHighlight = useCallback(() => {
    const graph = graphRef.current
    if (!graph) return
    const selected = selectedIndices()
    const range = timeRangeRef.current
    const highlight = range
      ? graphHighlight(data, selected, range)
      : selected && {
          points: selected,
          links: graph.getConnectedLinkIndices(selected),
        }
    const focus = selectionRef.current?.focus
    graph.setConfigPartial({
      highlightedPointIndices: highlight?.points,
      highlightedLinkIndices: highlight?.links,
      focusedPointIndex: focus,
    })
    labelsRef.current?.setHighlight(highlight?.points ?? null, focus)
    labelsRef.current?.draw()
  }, [data, selectedIndices])

  const show = useCallback(
    (selection: PointSelection | null, range: TimeRange | null) => {
      selectionRef.current = selection?.indices.length ? selection : null
      timeRangeRef.current = range
      setTimeRange(range)
      applyHighlight()
    },
    [applyHighlight],
  )

  /** Selects points and keeps the time range. */
  const select = useCallback(
    (selection: PointSelection | null) => show(selection, timeRangeRef.current),
    [show],
  )

  /** Selects points in place of all that was selected, the time range too. */
  const selectOnly = useCallback(
    (selection: PointSelection | null) => {
      setIsTimelinePlaying(false)
      show(selection, null)
    },
    [show],
  )

  const changeTimeRange = useCallback(
    (range: TimeRange | null) => {
      const selection = selectionRef.current
      // The page lists the points of the lasso or the edges of the range, not
      // both, so a range ends the lasso selection.
      show(selection?.isLasso ? null : selection, range)
      onSelectionChangeRef.current(range && { source: "timeline", range })
    },
    [show],
  )

  const getPointIndicesForIds = useCallback(
    (ids: string[]) => {
      const indices = ids.map((id) => data.indexById.get(id))
      return [...new Set(indices.filter((index) => index !== undefined))]
    },
    [data],
  )

  const focusSearchIds = useCallback(
    (ids: string[]) => {
      const indices = getPointIndicesForIds(ids)
      if (indices.length === 0) return
      select({ indices, withNeighbors: false })
      graphRef.current?.fitViewByPointIndices(
        indices,
        CAMERA_MOVE_MS,
        FOCUS_FIT_PADDING,
      )
    },
    [getPointIndicesForIds, select],
  )

  const toggleSimulation = () => {
    manualSimulationControlRef.current = true
    if (isSimulationRunning) graphRef.current?.pause()
    else graphRef.current?.start(GRAPH_SIMULATION_RESTART_ALPHA)
  }

  const clearSelection = useCallback(() => {
    selectOnly(null)
    onSelectionChangeRef.current(null)
  }, [selectOnly])

  const selectKind = useCallback(
    (kind: GraphKind) => {
      selectOnly({ indices: kind.points, withNeighbors: false })
      onSelectionChangeRef.current(null)
    },
    [selectOnly],
  )

  const clearSelectionFilters = useCallback(() => {
    setIsLassoActive(false)
    if (!manualSimulationControlRef.current) graphRef.current?.pause()
    clearSelection()
  }, [clearSelection])

  const handleLassoPath = (path: [number, number][]) => {
    const indices = graphRef.current?.findPointsInPolygon(path) ?? []
    setIsLassoActive(false)
    selectOnly({ indices, withNeighbors: false, isLasso: true })
    const nodeIds = indices.flatMap((index) => data.pointIds[index] ?? [])
    onSelectionChangeRef.current(
      nodeIds.length > 0 ? { source: "lasso", nodeIds } : null,
    )
  }

  const toggleTimelinePlayback = () => {
    if (!historyRange) return
    if (!isTimelinePlaying && !timeRangeRef.current) {
      changeTimeRange(firstPlaybackRange(historyRange))
    }
    setIsTimelinePlaying(!isTimelinePlaying)
  }

  // The playback moves the range one bar later on each tick, and clears it at
  // the end of the history.
  useEffect(() => {
    if (!isTimelinePlaying || !historyRange) return
    const timer = setInterval(() => {
      const range = timeRangeRef.current
      const next =
        range && nextPlaybackRange(range, historyRange, TIMELINE_BAR_COUNT)
      changeTimeRange(next)
      if (!next) setIsTimelinePlaying(false)
    }, 50)
    return () => clearInterval(timer)
  }, [isTimelinePlaying, historyRange, changeTimeRange])

  const captureScreenshot = () => {
    const source = graphHostRef.current?.querySelector("canvas")
    if (!graphRef.current || !source) return
    // The browser clears a WebGL canvas after it shows a frame. So draw the
    // frame again and copy it in the same task, or the image is blank.
    graphRef.current.renderOneFrame()
    const copy = document.createElement("canvas")
    copy.width = source.width
    copy.height = source.height
    copy.getContext("2d")?.drawImage(source, 0, 0)
    copy.toBlob((image) => {
      if (!image) return
      const link = document.createElement("a")
      link.href = URL.createObjectURL(image)
      link.download = "ctxpipe-knowledge-graph.png"
      link.click()
      URL.revokeObjectURL(link.href)
    })
  }

  const zoomBy = (factor: number) => {
    const graph = graphRef.current
    graph?.setZoomLevel(graph.getZoomLevel() * factor, 180)
  }

  useImperativeHandle(
    ref,
    () => ({
      fitView: () => {
        graphRef.current?.fitView(CAMERA_MOVE_MS, VIEW_FIT_PADDING)
      },
      fitToIds: (ids: string[], options?: FitToIdsOptions) => {
        const graph = graphRef.current
        const indices = getPointIndicesForIds(ids)
        if (!graph || indices.length === 0) return
        const positions = graph.getPointPositionsArray()
        const coordinates = focusFitCoordinates(
          indices,
          (index) => {
            const x = positions[index * 2]
            const y = positions[index * 2 + 1]
            return x === undefined || y === undefined ? undefined : [x, y]
          },
          options,
        )
        graph.fitViewByPointPositions(
          coordinates,
          CAMERA_MOVE_MS,
          options?.padding ?? FOCUS_FIT_PADDING,
        )
      },
      focusNode: (id: string) => {
        graphRef.current?.fitViewByPointIndices(
          getPointIndicesForIds([id]),
          CAMERA_MOVE_MS,
        )
      },
      focusNeighborhood: (id: string) => {
        const indices = getPointIndicesForIds([id])
        const neighbors =
          graphRef.current?.getNeighboringPointIndices(indices) ?? []
        graphRef.current?.fitViewByPointIndices(
          [...indices, ...neighbors],
          CAMERA_MOVE_MS,
        )
      },
      selectPoints: (ids: string[]) => {
        select({ indices: getPointIndicesForIds(ids), withNeighbors: false })
      },
      selectPointsWithAdjacentEdges: (ids: string[]) => {
        select({ indices: getPointIndicesForIds(ids), withNeighbors: true })
      },
      selectNeighborhood: (id: string) => {
        const indices = getPointIndicesForIds([id])
        const [focus] = indices
        // After a click on a point, the page selects the same point again.
        if (focus === undefined || focus === selectionRef.current?.focus) return
        select({ indices, withNeighbors: true, focus })
      },
      unselectAll: () => select(null),
      clearSelectionFilters,
    }),
    [clearSelectionFilters, getPointIndicesForIds, select],
  )

  useEffect(() => {
    const host = graphHostRef.current
    if (!host || !hasWebgl || data.pointIds.length === 0) return

    let cancelled = false
    let hasInitialFit = false
    let fitTimer: ReturnType<typeof setTimeout> | undefined
    let revealTimer: ReturnType<typeof setTimeout> | undefined
    let autoSettleTimer: ReturnType<typeof setTimeout> | undefined
    manualSimulationControlRef.current = false
    setIsLassoActive(false)
    setStage("preparing")

    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches
    const drawLabels = () => {
      if (hasInitialFit) labelsRef.current?.draw()
    }
    const fitAndRevealOnce = () => {
      if (hasInitialFit) return
      hasInitialFit = true
      // A link to a node selects it before the graph shows: show that part.
      const landing = selectedIndices()
      if (landing) {
        graph.fitViewByPointIndices(landing, 0, FOCUS_FIT_PADDING)
      } else {
        graph.fitView(0, INITIAL_EXTENTS_FIT_PADDING)
      }
      revealTimer = setTimeout(() => {
        setStage("revealed")
        drawLabels()
      }, REVEAL_AFTER_FIT_MS)
    }
    const handleClick = (index: number) => {
      if (!manualSimulationControlRef.current) graph.pause()
      selectOnly({ indices: [index], withNeighbors: true, focus: index })
      onPointClickRef.current(data.pointIds[index] ?? null)
    }
    const handleBackgroundClick = () => {
      clearSelection()
      onBackgroundClickRef.current()
    }

    const { isLarge } = data
    const graph = new Graph(host, {
      ...GRAPH_SIMULATION_PRESET,
      // With reduced motion the layout runs in fewer steps, out of view, and
      // the graph shows only when the layout has stopped. The count of steps
      // does not depend on time, so the layout is the same on each device.
      ...(reduceMotion && { simulationDecay: 300 }),
      // The same rows give the same layout.
      randomSeed: "ctxpipe",
      pointGreyoutOpacity: 0.15,
      pointSamplingDistance: 170,
      // The lasso takes a point when its center is in the shape.
      pointSelectionMode: "center",
      hoveredPointCursor: "pointer",
      linkDefaultColor: LINK_BASE,
      linkDefaultWidth: isLarge ? 0.5 : 0.8,
      hoveredLinkColor: "#fafafa",
      hoveredLinkWidthIncrease: isLarge ? 1.8 : 2.4,
      backgroundColor: PAGE_BG,
      fitViewOnInit: false,
      pixelRatio: isLarge ? 1 : Math.min(window.devicePixelRatio || 1, 2),
      onPointClick: handleClick,
      onLinkClick: handleBackgroundClick,
      onBackgroundClick: handleBackgroundClick,
      onZoom: drawLabels,
      onSimulationTick: drawLabels,
      onSimulationStart: () => setIsSimulationRunning(true),
      onSimulationPause: () => {
        setIsSimulationRunning(false)
        if (reduceMotion) fitAndRevealOnce()
        drawLabels()
      },
      onSimulationEnd: () => {
        setIsSimulationRunning(false)
        fitAndRevealOnce()
        drawLabels()
      },
    })
    graphRef.current = graph

    graph.ready
      .then(() => {
        if (cancelled) return
        graph.setPointPositions(
          startPositions(
            data.pointIds,
            graph.config.spaceSize / 2,
            lastPositionsRef.current,
          ),
        )
        graph.setPointColors(data.pointColors)
        graph.setPointSizes(data.pointSizes)
        graph.setPointClusters(data.pointClusters)
        graph.setLinks(data.links)
        graph.setLinkWidths(data.linkWidths)
        graph.render()
        graph.start()
        setIsSimulationRunning(true)
        labelsRef.current = createGraphLabelLayer({
          host,
          graph,
          data,
          onPointClick: handleClick,
          onKindClick: selectKind,
        })
        applyHighlight()
        setStage("layout")
        if (reduceMotion) return
        fitTimer = setTimeout(fitAndRevealOnce, REVEAL_AFTER_REBUILD_MS)
        autoSettleTimer = setTimeout(() => {
          if (!manualSimulationControlRef.current) graph.pause()
        }, INITIAL_SIMULATION_AUTO_SETTLE_MS)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        // The engine can still run: its end must not show the graph.
        hasInitialFit = true
        setPrepError(error instanceof Error ? error.message : String(error))
        setStage("error")
      })

    return () => {
      cancelled = true
      clearTimeout(fitTimer)
      clearTimeout(revealTimer)
      clearTimeout(autoSettleTimer)
      const positions = graph.getPointPositionsArray()
      if (positions.length > 0) {
        lastPositionsRef.current = new Map(
          data.pointIds.map((id, index) => [
            id,
            [positions[index * 2] ?? 0, positions[index * 2 + 1] ?? 0],
          ]),
        )
      }
      // The indices of a selection belong to these rows.
      selectionRef.current = null
      labelsRef.current?.destroy()
      labelsRef.current = null
      graphRef.current = null
      graph.destroy()
    }
  }, [
    data,
    hasWebgl,
    applyHighlight,
    clearSelection,
    selectKind,
    selectOnly,
    selectedIndices,
  ])

  if (points.length === 0) {
    return (
      <div className="absolute inset-0" style={{ backgroundColor: PAGE_BG }} />
    )
  }

  if (hasWebgl === false) {
    return (
      <div
        className="absolute inset-0 flex items-center justify-center px-6"
        style={{ backgroundColor: PAGE_BG }}
      >
        <GraphUnavailable
          title="This browser cannot show the graph"
          message="The graph needs WebGL 2. Turn on hardware acceleration in the browser settings, or use a browser that supports WebGL 2."
        />
      </div>
    )
  }

  return (
    <div className="relative h-full min-h-0 w-full min-w-0">
      <div
        ref={graphHostRef}
        className="absolute inset-0 h-full min-h-0 w-full min-w-0 outline-none [&_canvas]:outline-none"
        style={{
          backgroundColor: PAGE_BG,
          opacity: isSettled ? 1 : 0,
        }}
      />
      {isSettled ? (
        <>
          {isLassoActive ? <LassoOverlay onDraw={handleLassoPath} /> : null}
          <div className="pointer-events-auto absolute left-2 top-2 z-20 flex flex-col gap-2">
            <ToolRail>
              <GraphControlButton
                active={isLassoActive}
                label={isLassoActive ? "Return to cursor" : "Lasso select"}
                onClick={() => setIsLassoActive(!isLassoActive)}
              >
                <LassoIcon />
              </GraphControlButton>
              <GraphControlButton
                label={isSimulationRunning ? "Pause layout" : "Play layout"}
                onClick={toggleSimulation}
              >
                {isSimulationRunning ? <PauseIcon /> : <PlayIcon />}
              </GraphControlButton>
              <GraphControlButton
                label="Reset selections"
                onClick={() => {
                  clearSelectionFilters()
                  onBackgroundClickRef.current()
                }}
              >
                <ClearIcon />
              </GraphControlButton>
              <GraphControlButton
                label="Capture screenshot"
                onClick={captureScreenshot}
              >
                <CameraIcon />
              </GraphControlButton>
            </ToolRail>
            <ToolRail>
              <GraphControlButton label="Zoom in" onClick={() => zoomBy(1.25)}>
                <ZoomInIcon />
              </GraphControlButton>
              <GraphControlButton
                label="Zoom out"
                onClick={() => zoomBy(1 / 1.25)}
              >
                <ZoomOutIcon />
              </GraphControlButton>
              <GraphControlButton
                label="Reset view"
                onClick={() =>
                  graphRef.current?.fitView(CAMERA_MOVE_MS, VIEW_FIT_PADDING)
                }
              >
                <ResetViewIcon />
              </GraphControlButton>
            </ToolRail>
            {onTips ? (
              <div className="relative">
                <ToolRail>
                  <GraphControlButton
                    active={tipsActive}
                    label={tipsActive ? "Hide tips" : "Show tips"}
                    onClick={onTips}
                  >
                    <IconHelp aria-hidden />
                  </GraphControlButton>
                </ToolRail>
                {tipsActive && tipsPanel ? (
                  <div className="pointer-events-auto absolute left-full top-0 z-30 ml-2 w-80 max-w-[min(20rem,calc(100cqw-4.5rem))]">
                    {tipsPanel}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div
            className={cn(
              "pointer-events-auto absolute left-16 right-2 top-2 z-10 flex h-10 justify-center transition-opacity",
              drawerOpen && "opacity-40",
            )}
            inert={drawerOpen}
          >
            <div className="flex h-10 w-full max-w-xl items-stretch gap-3">
              <FloatingPanel className="min-w-0 flex-1 px-3 py-1.5">
                <FallbackGraphSearch
                  points={points}
                  onFocusIds={focusSearchIds}
                />
              </FloatingPanel>
              {centerControls ? (
                <div className="flex items-center" aria-hidden>
                  <div className="h-5 w-px bg-zinc-800/95" />
                </div>
              ) : null}
              {centerControls}
            </div>
          </div>

          <div
            className={cn(
              "pointer-events-none absolute inset-x-2 bottom-2 z-10 flex flex-col gap-2 transition-opacity",
              drawerOpen && "opacity-40",
            )}
            inert={drawerOpen}
          >
            <GraphLegends data={data} onKindPress={selectKind} />
            <div className="pointer-events-auto">
              <FloatingPanel className="px-2 py-1 text-foreground">
                <div className="flex items-center gap-1">
                  {history && history.lastStamp > history.rangeStart ? (
                    <GraphControlButton
                      label={
                        isTimelinePlaying ? "Pause history" : "Play history"
                      }
                      onClick={toggleTimelinePlayback}
                    >
                      {isTimelinePlaying ? <PauseIcon /> : <PlayIcon />}
                    </GraphControlButton>
                  ) : null}
                  <div className="min-w-0 flex-1">
                    <ObservationTimeline
                      buckets={history}
                      history={historyRange}
                      range={timeRange}
                      onBrush={(range) => {
                        setIsTimelinePlaying(false)
                        changeTimeRange(range)
                      }}
                    />
                  </div>
                </div>
                {footerMetadata ? (
                  <div className="mt-1 border-t border-border pt-1 text-xs text-muted-foreground">
                    {footerMetadata}
                  </div>
                ) : null}
              </FloatingPanel>
            </div>
          </div>
        </>
      ) : null}
      {stage === "layout" ? (
        <LayoutProgressOverlay
          nodeCount={points.length}
          edgeCount={links.length}
          estimatedMs={REVEAL_AFTER_REBUILD_MS + REVEAL_AFTER_FIT_MS}
        />
      ) : null}
      {stage === "preparing" || stage === "error" ? (
        <div
          className="absolute inset-0 flex items-center justify-center px-6"
          style={{ backgroundColor: PAGE_BG }}
        >
          {stage === "preparing" ? (
            <GraphWaitState
              title="Preparing graph"
              counts={`${points.length.toLocaleString()} nodes · ${links.length.toLocaleString()} edges`}
            />
          ) : (
            <GraphPrepFailed message={prepError} />
          )}
        </div>
      ) : null}
    </div>
  )
})

function FallbackGraphSearch({
  points,
  onFocusIds,
}: {
  points: GraphPointRow[]
  onFocusIds: (ids: string[]) => void
}) {
  const [query, setQuery] = useState("")
  const trimmed = query.trim().toLowerCase()
  const searchIndex = useMemo(
    () =>
      points.map((point) => ({
        point,
        searchText: [point.id, point.label, point.kind, point.summary]
          .join(" ")
          .toLowerCase(),
      })),
    [points],
  )
  const matches = useMemo(() => {
    if (!trimmed) return []
    return searchIndex
      .filter((entry) => entry.searchText.includes(trimmed))
      .map((entry) => entry.point)
      .slice(0, 8)
  }, [searchIndex, trimmed])

  const focusMatches = () => {
    if (matches.length === 0) return
    onFocusIds(matches.map((point) => point.id))
  }

  return (
    <div className="relative w-full">
      <label htmlFor="kg-fallback-search" className="sr-only">
        Search nodes
      </label>
      <input
        id="kg-fallback-search"
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") focusMatches()
        }}
        placeholder="Search nodes"
        className="h-7 w-full border-0 bg-transparent pr-2 text-sm leading-7 text-foreground outline-none placeholder:text-muted-foreground"
      />
      {trimmed ? (
        <div className="absolute left-0 right-0 top-full z-50 mt-2 max-h-72 overflow-y-auto rounded-md border border-border bg-zinc-900 p-1">
          {matches.length > 0 ? (
            <>
              {/* The teal face marks the action that acts on all the
                  matches. The 1px border and 7px inline padding put the label
                  on the 8px text inset of the match rows below it. */}
              <Button
                variant="quiet"
                onPress={focusMatches}
                className="mb-1 w-full justify-start border-teal-500/30 bg-teal-500/10 px-[7px] text-left text-teal-200 hover:bg-teal-500/15 hover:text-teal-200 pressed:bg-teal-500/20"
              >
                Focus {matches.length.toLocaleString()} result
                {matches.length === 1 ? "" : "s"}
              </Button>
              {matches.map((point) => (
                <button
                  key={point.id}
                  type="button"
                  onClick={() => onFocusIds([point.id])}
                  className="block w-full rounded-md px-2 py-1.5 text-left hover:bg-white/5"
                >
                  <span className="block truncate text-sm text-foreground">
                    {point.label}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {point.kind}
                  </span>
                </button>
              ))}
            </>
          ) : (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">
              No matching nodes
            </p>
          )}
        </div>
      ) : null}
    </div>
  )
}

function GraphControlButton({
  active = false,
  children,
  label,
  onClick,
}: {
  active?: boolean
  children: ReactNode
  label: string
  onClick: () => void
}) {
  return (
    <Button
      variant="quiet"
      size="sm"
      aria-label={label}
      aria-pressed={active}
      onPress={onClick}
      className={active ? "bg-teal-400/10 text-teal-200" : undefined}
    >
      {children}
    </Button>
  )
}

function ToolRail({ children }: { children: ReactNode }) {
  return (
    // No gap: the padding of each button gives the space between the icons.
    <FloatingPanel className="flex flex-col items-center p-0.5 text-muted-foreground">
      {children}
    </FloatingPanel>
  )
}

function PlayIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="currentColor">
      <title>Play layout</title>
      <path d="M8 5v14l11-7z" />
    </svg>
  )
}

function PauseIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="currentColor">
      <title>Pause layout</title>
      <path d="M7 5h4v14H7z" />
      <path d="M13 5h4v14h-4z" />
    </svg>
  )
}

function LassoIcon() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
    >
      <title>Lasso select</title>
      <path d="M6 6c4-3 12-1 13 4 1 4-4 7-9 6-5-1-7-6-4-10Z" />
      <path d="M7 16 5 21" />
      <path d="m5 21 5-2" />
    </svg>
  )
}

function ClearIcon() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
    >
      <title>Reset selections</title>
      <path d="m5 5 14 14" />
      <path d="M8 4h8a4 4 0 0 1 4 4v8" />
      <path d="M16 20H8a4 4 0 0 1-4-4V8" />
    </svg>
  )
}

function CameraIcon() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
    >
      <title>Capture screenshot</title>
      <path d="M14.5 4.5 16 7h3a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h3l1.5-2.5h5Z" />
      <circle cx="12" cy="13" r="3.5" />
    </svg>
  )
}

function ZoomInIcon() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="1.8"
    >
      <title>Zoom in</title>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  )
}

function ZoomOutIcon() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="1.8"
    >
      <title>Zoom out</title>
      <path d="M5 12h14" />
    </svg>
  )
}

function ResetViewIcon() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
    >
      <title>Reset view</title>
      <path d="M8 4H4v4" />
      <path d="M16 4h4v4" />
      <path d="M20 16v4h-4" />
      <path d="M4 16v4h4" />
    </svg>
  )
}

function GraphPrepFailed({ message }: { message: string | null }) {
  return <GraphUnavailable title="Couldn’t prepare graph" message={message} />
}

function GraphUnavailable({
  title,
  message,
}: {
  title: string
  message: string | null
}) {
  return (
    <div className="w-full max-w-sm text-left">
      <InlineAlert variant="error" title={message ? title : undefined}>
        {message ?? title}
      </InlineAlert>
    </div>
  )
}

/** `GraphWaitState` with the time since the start of the layout, for the short
 * time before the first fit. */
function LayoutProgressOverlay({
  nodeCount,
  edgeCount,
  estimatedMs,
}: {
  nodeCount: number
  edgeCount: number
  estimatedMs: number
}) {
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    const start = Date.now()
    const id = window.setInterval(() => {
      setElapsed(Date.now() - start)
    }, 120)
    return () => window.clearInterval(id)
  }, [])

  // Clamp at 99% so the bar never reads as "done" before the reveal fires.
  const progress = Math.min(99, (elapsed / estimatedMs) * 100)

  return (
    <output
      className="pointer-events-none absolute inset-0 flex items-center justify-center px-6"
      style={{ backgroundColor: PAGE_BG }}
    >
      <GraphWaitState
        title="Laying out graph"
        counts={`${nodeCount.toLocaleString()} nodes · ${edgeCount.toLocaleString()} edges · ${(elapsed / 1000).toFixed(1)} s`}
        progress={progress}
      />
    </output>
  )
}
