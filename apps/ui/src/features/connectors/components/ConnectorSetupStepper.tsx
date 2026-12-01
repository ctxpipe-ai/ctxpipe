import { IconCheck } from "@tabler/icons-react"
import type { ReactNode } from "react"

import {
  PullRequestsToMerge,
  usePullRequestMerges,
} from "@/features/workspace-sources/PullRequestsToMerge"
import type { OpenedPullRequest } from "@/features/workspace-sources/useAddToWorkspaces"

type StepVisualState = "done" | "current" | "upcoming" | "done_after"

type ConnectorSetupStepDef = {
  readonly id: string
  readonly label: string
}

function statusForIndex(
  i: number,
  serverIndex: number,
  focusOverride: number | null | undefined,
  stepLength: number,
): StepVisualState {
  const len = stepLength
  if (focusOverride != null && focusOverride < serverIndex) {
    if (i < focusOverride) return "done"
    if (i === focusOverride) return "current"
    if (i < serverIndex) return "done_after"
    return "upcoming"
  }
  if (serverIndex >= len) {
    return i < serverIndex ? "done" : "upcoming"
  }
  if (i < serverIndex) return "done"
  if (i === serverIndex) return "current"
  return "upcoming"
}

type ConnectorSetupStepperProps = {
  steps: readonly ConnectorSetupStepDef[]
  /** First incomplete step index, or `steps.length` when all done. */
  currentIndex: number
  /** When revisiting, this index is highlighted as active (must be `< currentIndex` when set). */
  focusOverride?: number | null
  /** Previous / current step clicks (wizard only). */
  onStepSelect?: (index: number) => void
  /**
   * The merge step after the listed steps, when the save opened source pull
   * requests: a selected card with its number, its state and the links.
   */
  mergeStep?: {
    orgSlug: string
    pullRequests: OpenedPullRequest[]
    /** Replaces the default sentence, for a provider-specific note. */
    detail?: ReactNode
  }
  className?: string
}

/**
 * The marker of a setup step: a check when the step is done, else its
 * number. The marker of the current step has the primary border. It has the
 * box of a checkbox (18 px), so the step markers and the checkboxes of a
 * setup dialog share one center line.
 */
function StepMarker({
  state,
  number,
}: {
  state: StepVisualState
  number: number
}) {
  if (state === "done" || state === "done_after") {
    return (
      <span
        className={`flex size-4.5 shrink-0 items-center justify-center rounded-md border border-emerald-500 bg-zinc-900 ${state === "done_after" ? "opacity-60" : ""}`}
        aria-hidden
      >
        <IconCheck className="size-3.5 text-emerald-500" stroke={2.5} />
      </span>
    )
  }
  return (
    <span
      className={
        state === "current"
          ? "flex size-4.5 shrink-0 items-center justify-center rounded-md border border-primary bg-zinc-900 text-xs font-medium text-primary"
          : "flex size-4.5 shrink-0 items-center justify-center rounded-md border border-zinc-600 bg-zinc-900 text-xs text-muted-foreground"
      }
    >
      {number}
    </span>
  )
}

/**
 * The numbered step list of a connector setup dialog or wizard. It shows which
 * steps are done and which step is current, and lets a person go back to a
 * done step. The Workspace create form uses it too.
 */
export function ConnectorSetupStepper({
  steps,
  currentIndex,
  focusOverride = null,
  onStepSelect,
  mergeStep,
  className = "",
}: ConnectorSetupStepperProps) {
  return (
    <ol className={`space-y-2 ${className}`}>
      {steps.map((step, i) => {
        const state = statusForIndex(
          i,
          currentIndex,
          focusOverride,
          steps.length,
        )
        const isInteractive =
          onStepSelect &&
          (i < currentIndex || (focusOverride != null && i === currentIndex))

        const labelClasses =
          state === "current"
            ? "type-label text-foreground"
            : "type-body text-muted-foreground"

        // The marker is as high as the first line of the label and centers
        // on it, so a label that wraps keeps its marker on its first line.
        // The label keeps its line box (trim-none): the marker centers on it.
        const icon = (
          <span className="flex h-lh shrink-0 items-center">
            <StepMarker state={state} number={i + 1} />
          </span>
        )

        const label = (
          <div className={`min-w-0 trim-none ${labelClasses}`}>
            {step.label}
          </div>
        )

        return (
          <li
            key={step.id}
            className="text-sm"
            data-state={state}
            aria-current={state === "current" ? "step" : undefined}
          >
            {isInteractive ? (
              <button
                type="button"
                className={`flex w-full min-w-0 items-start gap-3 rounded-md text-left outline-none transition hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-primary/50 ${state === "done_after" ? "opacity-90" : ""}`}
                onClick={() => onStepSelect(i)}
              >
                {icon}
                {label}
              </button>
            ) : (
              <div className="flex items-start gap-3">
                {icon}
                {label}
              </div>
            )}
          </li>
        )
      })}
      {mergeStep ? (
        <MergeStepItem number={steps.length + 1} {...mergeStep} />
      ) : null}
    </ol>
  )
}

/** The merge step: the stepper frames the content of `PullRequestsToMerge`. */
function MergeStepItem(props: {
  number: number
  orgSlug: string
  pullRequests: OpenedPullRequest[]
  detail?: ReactNode
}) {
  const merged = usePullRequestMerges(props.orgSlug, props.pullRequests)
  const done = merged.every(Boolean)
  return (
    <li
      className="-mx-3 mt-3 flex items-start gap-3 rounded-md bg-muted/40 p-3 ring-1 ring-border ring-inset"
      data-state={done ? "done" : "current"}
      aria-current={done ? undefined : "step"}
    >
      <span className="shrink-0">
        <StepMarker state={done ? "done" : "current"} number={props.number} />
      </span>
      <PullRequestsToMerge
        pullRequests={props.pullRequests}
        merged={merged}
        detail={props.detail}
      />
    </li>
  )
}
