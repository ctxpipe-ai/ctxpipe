import { useQuery } from "@tanstack/react-query"
import { incidentIoSourceScopeSchema } from "backend/domain/workspace-sources/providers/incident-io"
import { useState } from "react"

import { Checkbox } from "@/components/ui/Checkbox"
import { CheckboxGroup } from "@/components/ui/CheckboxGroup"
import { InlineAlert } from "@/components/ui/InlineAlert"
import {
  Skeleton,
  SkeletonText,
  useSkeletonHold,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { IncidentIoMark } from "@/features/connectors/components/IncidentIoMark"
import {
  incidentIoConnectorKeys,
  fetchIncidentIoSeverities,
} from "@/features/connectors/queries/incident-io-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

/**
 * Select the incident.io severities of a source. ctxpipe syncs the public
 * incidents of each severity, with their follow-ups and post-mortems.
 */
export function IncidentIoScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const [selected, setSelected] = useState<string[]>(() => {
    const parsed = incidentIoSourceScopeSchema.safeParse(initialScope)
    return parsed.success ? parsed.data.severities : []
  })
  const severitiesQuery = useQuery({
    queryKey: incidentIoConnectorKeys.severities(orgSlug, connectionId),
    queryFn: () => fetchIncidentIoSeverities(orgSlug, connectionId),
    retry: retryQuery,
  })
  const loading = useSkeletonHold(severitiesQuery.isPending)
  const severities = severitiesQuery.data?.items ?? []
  // A selected severity that incident.io no longer lists shows by its id, so
  // the user can always see and clear it.
  const listed = [
    ...selected
      .filter((id) => !severities.some((severity) => severity.id === id))
      .map((id) => ({ id, name: id })),
    ...severities,
  ]
  const update = (next: string[]) => {
    setSelected(next)
    const parsed = incidentIoSourceScopeSchema.safeParse({ severities: next })
    onChange(parsed.success ? parsed.data : null)
  }
  const heading = label
    ? `incident.io severities for ${label}`
    : "incident.io severities"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="ctxpipe syncs the newest 500 public incidents of each severity from the last 90 days, with their follow-ups and post-mortems. Private incidents never sync."
      />
      <div className="max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))] min-h-0 overflow-auto rounded-md border border-border p-3">
        {loading ? (
          <div className="flex flex-col gap-2" aria-busy>
            <span className="sr-only">Loading incident.io severities</span>
            {[0, 1, 2].map((row) => (
              <div key={row} className="flex h-5 items-center gap-2">
                <Skeleton className="size-4.5 shrink-0" />
                <SkeletonText
                  className="min-w-0 flex-1 text-sm"
                  boneClassName="h-3.5 w-24"
                />
              </div>
            ))}
          </div>
        ) : severitiesQuery.isError ? (
          <InlineAlert variant="error">
            {severitiesQuery.error instanceof Error
              ? severitiesQuery.error.message
              : "Could not load incident.io severities. Try again."}
          </InlineAlert>
        ) : listed.length === 0 ? (
          <p className="type-body text-muted-foreground">
            The incident.io organization has no severities.
          </p>
        ) : (
          <CheckboxGroup
            aria-label="incident.io severities"
            value={selected}
            onChange={(ids) =>
              // Keep the order of the selection, then add new picks at the end.
              update([
                ...selected.filter((id) => ids.includes(id)),
                ...ids.filter((id) => !selected.includes(id)),
              ])
            }
          >
            {listed.map((severity) => (
              <Checkbox key={severity.id} value={severity.id}>
                <span className="min-w-0 truncate">{severity.name}</span>
              </Checkbox>
            ))}
          </CheckboxGroup>
        )}
      </div>
      {/* A failed load shows its error alone: the user cannot select now. */}
      {selected.length === 0 && !severitiesQuery.isError ? (
        <p className="type-body text-muted-foreground">
          Select at least one severity.
        </p>
      ) : null}
      <ScopeLimitAlert
        schema={incidentIoSourceScopeSchema}
        scope={{ severities: selected }}
      />
    </section>
  )
}

/** incident.io source UI: the severities of the organization. */
export const incidentIoSourceUi: SourceProviderUi = {
  Icon: IncidentIoMark,
  ScopeEditor: IncidentIoScopeEditor,
}
