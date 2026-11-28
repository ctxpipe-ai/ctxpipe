import {
  IconAlertTriangle,
  IconArrowRight,
  IconArrowUpRight,
  IconCheck,
  IconCopy,
  IconX,
} from "@tabler/icons-react"
import { type ReactNode, useMemo, useState } from "react"
import { Button as RACButton } from "react-aria-components"

import { Button } from "@/components/ui/Button"
import { focusRing } from "@/lib/react-aria-utils"
import { cn } from "@/lib/utils"

import { type ActivityBuckets, activityBuckets } from "./activity-buckets"
import { ActivitySparkline } from "./ActivitySparkline"
import { KIND_FALLBACK_COLOR } from "./theme"
import type { KnowledgeGraphNode, NodeClaim, NodeFacts } from "./types"

const OVERLAY_PANEL_CLASS =
  "absolute top-2 right-2 bottom-2 z-20 flex w-[min(28rem,calc(100%-1rem))] flex-col rounded-md border border-border bg-zinc-900 shadow-md"

/** 0.03 → "3%". Rounds to nearest whole percent, floors at 1% so the chip
 * still reads meaningfully for nodes at the very top. */
function formatPercentile(p: number): string {
  // Top-percentile: 0.97 means the node is AT the 97th percentile → top 3%.
  const topFraction = Math.max(0.01, 1 - p)
  return `${Math.round(topFraction * 100)}%`
}

function formatShortDate(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "2-digit",
  }).format(new Date(ms))
}

/** 0–1 confidence → label (shown verbatim) + colour token. */
function confidenceTone(c: number | null): { label: string; cls: string } {
  if (c == null) return { label: "—", cls: "text-muted-foreground" }
  const pct = Math.round(c * 100)
  if (c >= 0.85) return { label: `${pct}%`, cls: "text-teal-300" }
  if (c >= 0.65) return { label: `${pct}%`, cls: "text-amber-300" }
  return { label: `${pct}%`, cls: "text-rose-300" }
}

/** `peerDegrees` is the sorted (asc) degree list for this node's kind.
 * Returns null for sole-of-kind nodes where "Top 1% of 1" would be nonsense. */
function computePeerRank(
  degree: number,
  peerDegrees: number[],
): { percentile: number; rankFromTop: number; totalPeers: number } | null {
  if (peerDegrees.length < 2) return null
  // count peers strictly less than this node's degree (ties don't boost rank)
  let lo = 0
  let hi = peerDegrees.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((peerDegrees[mid] ?? 0) < degree) lo = mid + 1
    else hi = mid
  }
  const below = lo
  // percentile = fraction of peers at or below this node's degree
  const percentile = (below + 1) / peerDegrees.length
  const rankFromTop = peerDegrees.length - below
  return { percentile, rankFromTop, totalPeers: peerDegrees.length }
}

/** The weekly histogram of the claim stamps, for the node activity sparkline. */
function buildNodeActivityBuckets(claims: NodeClaim[]): ActivityBuckets | null {
  return activityBuckets(
    claims.flatMap((claim) =>
      claim.observedAt == null ? [] : [claim.observedAt],
    ),
    { minBuckets: 4, maxBuckets: 16 },
  )
}

/** Known node-payload fields worth showing as "kind-aware" chips. Anything
 * else in the payload is ignored to avoid leaking internals. */
const KIND_CHIP_FIELDS: Record<string, ReadonlyArray<string>> = {
  Service: ["owner_team", "tier", "language", "package"],
  App: ["platform", "package"],
  Library: ["language", "package"],
  Database: ["engine", "cluster"],
  API: ["protocol", "version"],
  Stream: ["platform", "schema_name"],
  Infrastructure: ["infra_kind", "platform"],
  Pattern: ["category"],
  InstructionUnit: ["intent", "modality", "path"],
  Skill: ["intent_summary"],
  PullRequest: [
    "number",
    "repository",
    "url",
    "review_decision",
    "merged_at",
    "author",
  ],
  File: ["path", "repository"],
  Issue: ["identifier", "state", "priority", "team", "project", "url"],
  Team: ["key", "source", "url"],
  Thread: ["channel_name", "permalink", "captured_at", "message_count"],
  Decision: ["status", "date", "path", "url"],
}

function extractKindChips(node: KnowledgeGraphNode): Array<[string, string]> {
  const chips: Array<[string, string]> = []
  const keys = KIND_CHIP_FIELDS[node.kind]
  if (!keys) return chips
  // The payload fields aren't surfaced on the current `/knowledge-graph`
  // endpoint — only `id`, `kind`, `name`, `summary`. This is here so it
  // Just Works the moment a future backend change ships richer payload.
  const raw = (node as unknown as Record<string, unknown>).payload
  const bag =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null
  for (const k of keys) {
    const v = bag?.[k]
    if (typeof v === "string" && v.length > 0) chips.push([k, v])
    else if (typeof v === "number") chips.push([k, String(v)])
  }
  return chips
}

/**
 * The drawer that shows the details of the one selected knowledge graph node:
 * its facts, activity, and neighbors. From it, the person focuses the node,
 * moves to a neighbor, or opens the source. For a selection of more than one
 * node, use `SelectionInspectorPanel`.
 */
export function NodeDetailDrawer({
  node,
  facts,
  kindColor,
  kindColors,
  nodeById,
  peerDegrees,
  open,
  onClose,
  onFocus,
  onNeighborSelect,
  onOpenSource,
}: {
  node: KnowledgeGraphNode
  facts: NodeFacts
  kindColor: string
  kindColors: Map<string, string>
  nodeById: Map<string, KnowledgeGraphNode>
  peerDegrees: number[]
  open: boolean
  onClose: () => void
  onFocus: () => void
  onNeighborSelect: (id: string) => void
  onOpenSource?: (path: string) => void
}) {
  return (
    <aside
      className={cn(
        OVERLAY_PANEL_CLASS,
        open
          ? "pointer-events-auto translate-x-0"
          : "pointer-events-none translate-x-full",
      )}
      aria-label={`Details for ${node.name ?? node.id}`}
      aria-hidden={!open}
    >
      <NodeDetailDrawerBody
        key={node.id}
        node={node}
        facts={facts}
        kindColor={kindColor}
        kindColors={kindColors}
        nodeById={nodeById}
        peerDegrees={peerDegrees}
        onClose={onClose}
        onFocus={onFocus}
        onNeighborSelect={onNeighborSelect}
        onOpenSource={onOpenSource}
      />
    </aside>
  )
}

function NodeDetailDrawerBody({
  node,
  facts,
  kindColor,
  kindColors,
  nodeById,
  peerDegrees,
  onClose,
  onFocus,
  onNeighborSelect,
  onOpenSource,
}: {
  node: KnowledgeGraphNode
  facts: NodeFacts
  kindColor: string
  kindColors: Map<string, string>
  nodeById: Map<string, KnowledgeGraphNode>
  peerDegrees: number[]
  onClose: () => void
  onFocus: () => void
  onNeighborSelect: (id: string) => void
  onOpenSource?: (path: string) => void
}) {
  const kind = node.kind || "Unknown"
  const title = node.name?.trim() || node.id
  const predicates = Array.from(facts.predicateCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
  const neighborKinds = Array.from(facts.neighborKindCounts.entries()).sort(
    (a, b) => b[1] - a[1],
  )
  const totalDegree = facts.inDegree + facts.outDegree

  const peerRank = useMemo(
    () => computePeerRank(totalDegree, peerDegrees),
    [totalDegree, peerDegrees],
  )
  const isIsolated = totalDegree <= 2

  /** Top 5 neighbors by claim count. Clicking pivots selection to that node. */
  const strongestConnections = useMemo(() => {
    const byNeighbor = new Map<string, number>()
    for (const c of facts.claims) {
      byNeighbor.set(c.neighborId, (byNeighbor.get(c.neighborId) ?? 0) + 1)
    }
    return Array.from(byNeighbor.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
  }, [facts.claims])

  const nodeActivity = useMemo(
    () => buildNodeActivityBuckets(facts.claims),
    [facts.claims],
  )

  const kindChips = useMemo(() => extractKindChips(node), [node])

  const [predicateFilter, setPredicateFilter] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const filteredClaims = useMemo(
    () =>
      predicateFilter
        ? facts.claims.filter((c) => c.predicate === predicateFilter)
        : facts.claims,
    [facts.claims, predicateFilter],
  )

  const copyId = () => {
    void navigator.clipboard
      .writeText(sourcePath)
      .then(() => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1800)
      })
      .catch(() => {})
  }

  const sourcePath = node.path ?? node.id
  const canOpenSource = onOpenSource != null && node.path != null

  return (
    <>
      <div className="flex items-start gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          {/* The title is the heading text, not a button face, so it is a raw React Aria button. */}
          <RACButton
            onPress={onFocus}
            aria-label={`Focus ${title} on the graph`}
            className={(renderProps) =>
              focusRing({
                ...renderProps,
                className:
                  "-ml-1 inline-flex max-w-full cursor-default items-center rounded-md px-1 text-left transition hover:bg-foreground/[0.06] pressed:bg-foreground/[0.08]",
              })
            }
          >
            <span className="block truncate text-lg font-medium leading-tight text-foreground">
              {title}
            </span>
          </RACButton>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Tag>
              <span
                className="size-1.5 shrink-0 rounded-sm"
                style={{ backgroundColor: kindColor }}
                aria-hidden
              />
              {kind}
            </Tag>
            {peerRank ? (
              <Tag
                title={`Rank ${peerRank.rankFromTop.toLocaleString()} of ${peerRank.totalPeers.toLocaleString()} ${kind} nodes by total connections`}
              >
                Top {formatPercentile(peerRank.percentile)}
              </Tag>
            ) : null}
            {isIsolated ? (
              <Tag
                className="border-amber-500/40 bg-amber-950 text-amber-200"
                title="Few or no connections — may indicate a stub or stale entity"
              >
                <IconAlertTriangle
                  className="size-3.5 text-amber-400"
                  aria-hidden
                />
                Loosely connected
              </Tag>
            ) : null}
          </div>
        </div>
        <Button
          variant="quiet"
          size="sm"
          onPress={onClose}
          aria-label="Close details"
        >
          <IconX className="text-muted-foreground" aria-hidden />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
        <Section label="Path">
          <div className="flex h-5 items-center gap-1">
            <p
              className="min-w-0 flex-1 truncate font-mono text-sm leading-5 text-foreground"
              title={sourcePath}
            >
              {sourcePath}
            </p>
            <Button
              variant="quiet"
              size="sm"
              onPress={copyId}
              aria-label={copied ? "Path copied" : "Copy path"}
              // The button fits in the 20px line of the path.
              className="size-5 p-0"
            >
              {copied ? (
                <IconCheck className="text-teal-400" aria-hidden />
              ) : (
                <IconCopy aria-hidden />
              )}
            </Button>
            {canOpenSource ? (
              <Button
                variant="quiet"
                size="sm"
                onPress={() => onOpenSource(sourcePath)}
                aria-label="Go to definition"
                // The button fits in the 20px line of the path.
                className="size-5 p-0"
              >
                <IconArrowUpRight aria-hidden />
              </Button>
            ) : null}
          </div>
        </Section>

        {kindChips.length > 0 ? (
          <Section label={`${kind} details`}>
            <ul className="flex flex-col gap-1.5">
              {kindChips.map(([k, v]) => (
                <li
                  key={k}
                  className="flex items-baseline justify-between gap-3"
                >
                  <span className="text-xs text-muted-foreground">{k}</span>
                  <span className="truncate text-sm text-foreground">{v}</span>
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        {node.summary?.trim() ? (
          <Section label="Summary">
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
              {node.summary}
            </p>
          </Section>
        ) : null}

        <Section label="Connections">
          <div
            role="img"
            className="flex items-center gap-2"
            aria-label={`${facts.inDegree.toLocaleString()} in, ${facts.outDegree.toLocaleString()} out`}
          >
            <p className="text-sm tabular-nums text-foreground">
              {facts.inDegree.toLocaleString()}{" "}
              <span className="text-muted-foreground">in</span>
            </p>
            <IconArrowRight
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden
            />
            <span
              className="size-4 shrink-0 rounded-sm"
              style={{ backgroundColor: kindColor }}
              aria-hidden
            />
            <IconArrowRight
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden
            />
            <p className="text-sm tabular-nums text-foreground">
              {facts.outDegree.toLocaleString()}{" "}
              <span className="text-muted-foreground">out</span>
            </p>
          </div>
        </Section>

        {nodeActivity ? (
          <Section label="Activity">
            <ActivitySparkline buckets={nodeActivity} />
          </Section>
        ) : null}

        {strongestConnections.length > 0 ? (
          <Section label="Strongest connections">
            <ul className="-mx-2 flex flex-col">
              {strongestConnections.map(([nid, count]) => {
                const nb = nodeById.get(nid)
                const k = nb?.kind || "Unknown"
                const color = kindColors.get(k) ?? KIND_FALLBACK_COLOR
                const name = nb?.name?.trim() || nid
                return (
                  <li key={nid}>
                    {/* A list row, not a button face, so it is a raw React Aria button. */}
                    <RACButton
                      onPress={() => onNeighborSelect(nid)}
                      className={(renderProps) =>
                        focusRing({
                          ...renderProps,
                          className:
                            "inline-flex w-full cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground transition hover:bg-foreground/[0.06] hover:text-foreground pressed:bg-foreground/[0.08]",
                        })
                      }
                    >
                      <span
                        className="inline-block size-2 shrink-0 rounded-sm"
                        style={{ backgroundColor: color }}
                        aria-hidden
                      />
                      <span className="min-w-0 flex-1 truncate text-left text-sm text-foreground">
                        {name}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {k}
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        ×{count}
                      </span>
                    </RACButton>
                  </li>
                )
              })}
            </ul>
          </Section>
        ) : null}

        {predicates.length > 0 ? (
          <Section label="Predicates">
            <div className="-mx-2 flex flex-wrap items-center gap-1.5">
              {predicates.map(([pred, count]) => {
                const active = predicateFilter === pred
                return (
                  <Button
                    key={pred}
                    variant={active ? "secondary" : "quiet"}
                    onPress={() => setPredicateFilter(active ? null : pred)}
                    aria-pressed={active}
                    size="sm"
                  >
                    <span>{pred}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {count}
                    </span>
                  </Button>
                )
              })}
              {predicateFilter ? (
                <Button
                  variant="quiet"
                  onPress={() => setPredicateFilter(null)}
                  size="sm"
                >
                  Clear filter
                </Button>
              ) : null}
            </div>
          </Section>
        ) : null}

        {facts.claims.length > 0 ? (
          <Section
            label={
              predicateFilter
                ? `Claims · ${filteredClaims.length.toLocaleString()} / ${facts.claims.length.toLocaleString()}`
                : `Claims · ${facts.claims.length.toLocaleString()}`
            }
          >
            <ClaimList
              claims={filteredClaims}
              nodeById={nodeById}
              kindColors={kindColors}
              onNeighborSelect={onNeighborSelect}
            />
          </Section>
        ) : null}

        {neighborKinds.length > 0 ? (
          <Section label="Neighbor kinds">
            <ul className="flex flex-col gap-1.5">
              {neighborKinds.map(([k, c]) => {
                const color = kindColors.get(k) ?? KIND_FALLBACK_COLOR
                return (
                  <li
                    key={k}
                    className="flex items-center gap-2 text-sm text-foreground"
                  >
                    <span
                      className="inline-block size-2 shrink-0 rounded-sm"
                      style={{ backgroundColor: color }}
                      aria-hidden
                    />
                    <span className="flex-1 truncate">{k}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {c}
                    </span>
                  </li>
                )
              })}
            </ul>
          </Section>
        ) : null}
      </div>
    </>
  )
}

function Tag({
  children,
  className,
  title,
}: {
  children: ReactNode
  className?: string
  title?: string
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md border border-border bg-zinc-800 px-2 py-0.5 text-xs text-muted-foreground",
        className,
      )}
      title={title}
    >
      {children}
    </span>
  )
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-t border-border/60 pt-5 first:border-t-0 first:pt-0">
      <h3 className="ctx-label">{label}</h3>
      {children}
    </section>
  )
}

function ClaimList({
  claims,
  nodeById,
  kindColors,
  onNeighborSelect,
}: {
  claims: NodeClaim[]
  nodeById: Map<string, KnowledgeGraphNode>
  kindColors: Map<string, string>
  onNeighborSelect: (id: string) => void
}) {
  // Most recent first; unknown timestamps sink to the bottom.
  const sorted = [...claims].sort((a, b) => {
    const ta = a.observedAt ?? Number.NEGATIVE_INFINITY
    const tb = b.observedAt ?? Number.NEGATIVE_INFINITY
    return tb - ta
  })

  return (
    <ul className="-mx-2 flex max-h-64 flex-col gap-2 overflow-y-auto">
      {sorted.map((c, i) => {
        const neighbor = nodeById.get(c.neighborId)
        const neighborKind = neighbor?.kind || "Unknown"
        const neighborName = neighbor?.name?.trim() || c.neighborId
        const kindColor = kindColors.get(neighborKind) ?? KIND_FALLBACK_COLOR
        const tone = confidenceTone(c.confidence)
        const when =
          c.observedAt != null ? formatShortDate(c.observedAt) : "unknown"
        const key = `${c.direction}-${c.predicate}-${c.neighborId}-${i}`
        return (
          <li key={key}>
            {/* A list row, not a button face, so it is a raw React Aria button. */}
            <RACButton
              onPress={() => onNeighborSelect(c.neighborId)}
              className={(renderProps) =>
                focusRing({
                  ...renderProps,
                  className:
                    "inline-flex w-full cursor-default flex-col items-stretch gap-0.5 rounded-md px-2 py-1.5 text-sm text-muted-foreground transition hover:bg-foreground/[0.06] hover:text-foreground pressed:bg-foreground/[0.08]",
                })
              }
            >
              <div className="flex items-center gap-1.5">
                <IconArrowRight
                  className={cn(
                    "size-3.5 shrink-0 text-muted-foreground",
                    c.direction === "in" && "-scale-x-100",
                  )}
                  aria-hidden
                />
                <span className="text-xs text-muted-foreground">
                  {c.predicate}
                </span>
                <Tag className="shrink-0">
                  <span
                    className="size-1.5 shrink-0 rounded-sm"
                    style={{ backgroundColor: kindColor }}
                    aria-hidden
                  />
                  {neighborKind}
                </Tag>
                <span className="ml-auto shrink-0 text-xs">
                  <span className="text-muted-foreground">confidence: </span>
                  <span className={cn("tabular-nums", tone.cls)}>
                    {tone.label}
                  </span>
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="min-w-0 truncate text-sm text-foreground">
                  {neighborName}
                </span>
                <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
                  {when}
                </span>
              </div>
            </RACButton>
          </li>
        )
      })}
    </ul>
  )
}
