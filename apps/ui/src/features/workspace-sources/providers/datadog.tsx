import { useQuery } from "@tanstack/react-query"
import { datadogSourceScopeSchema } from "backend/domain/workspace-sources/providers/datadog"
import { useState } from "react"

import { Checkbox } from "@/components/ui/Checkbox"
import { CheckboxGroup } from "@/components/ui/CheckboxGroup"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SearchField } from "@/components/ui/SearchField"
import {
  Skeleton,
  SkeletonText,
  useSkeletonHold,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { DatadogMark } from "@/features/connectors/components/DatadogMark"
import {
  datadogConnectorKeys,
  fetchDatadogCatalog,
} from "@/features/connectors/queries/datadog-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

type Option = { id: string; name: string }

/** The selected ids of each list. A notebook id is a string here, as in a checkbox. */
type Selection = { teams: string[]; services: string[]; notebooks: string[] }

const toScope = ({ teams, services, notebooks }: Selection) => ({
  ...(teams.length ? { teams } : {}),
  ...(services.length ? { services } : {}),
  ...(notebooks.length ? { notebooks: notebooks.map(Number) } : {}),
})

/**
 * Select the teams, services, and notebooks of a source. A team syncs its
 * services, monitors, and SLOs; a service syncs with its monitors and SLOs.
 */
export function DatadogScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const [selection, setSelection] = useState<Selection>(() => {
    const initial = datadogSourceScopeSchema.safeParse(initialScope).data
    return {
      teams: initial?.teams ?? [],
      services: initial?.services ?? [],
      notebooks: (initial?.notebooks ?? []).map(String),
    }
  })
  const [filter, setFilter] = useState("")
  const catalogQuery = useQuery({
    queryKey: datadogConnectorKeys.catalog(orgSlug, connectionId),
    queryFn: () => fetchDatadogCatalog(orgSlug, connectionId),
    retry: retryQuery,
  })
  const loading = useSkeletonHold(catalogQuery.isPending)
  const needle = filter.trim().toLowerCase()
  const data = catalogQuery.data
  const named = (names: string[]) => names.map((name) => ({ id: name, name }))
  const lists: {
    key: keyof Selection
    title: string
    catalog: Option[]
    /** The name of a selected item that Datadog no longer lists. */
    fallback: (id: string) => string
  }[] = [
    {
      key: "teams",
      title: "Teams",
      catalog: named(data?.teams ?? []),
      fallback: (id) => id,
    },
    {
      key: "services",
      title: "Services",
      catalog: named(data?.services ?? []),
      fallback: (id) => id,
    },
    {
      key: "notebooks",
      title: "Notebooks",
      catalog: (data?.notebooks ?? []).map(({ id, name }) => ({
        id: String(id),
        name,
      })),
      fallback: (id) => `Notebook ${id}`,
    },
  ]
  // Keep the order of the selection, then add new picks at the end.
  const pick = (key: keyof Selection, picked: string[]) => {
    const current = selection[key]
    const next = {
      ...selection,
      [key]: [
        ...current.filter((id) => picked.includes(id)),
        ...picked.filter((id) => !current.includes(id)),
      ],
    }
    setSelection(next)
    const parsed = datadogSourceScopeSchema.safeParse(toScope(next))
    onChange(parsed.success ? parsed.data : null)
  }
  const empty = lists.every(({ key }) => selection[key].length === 0)
  const heading = label
    ? `Datadog teams, services, and notebooks for ${label}`
    : "Datadog teams, services, and notebooks"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="A team syncs its services, monitors, and SLOs. A service syncs with its monitors and SLOs. Only definitions sync, not metrics, logs, or alert states."
      />
      <SearchField
        aria-label={`Filter Datadog teams, services, and notebooks for ${label ?? "this source"}`}
        placeholder="Filter teams, services, and notebooks"
        value={filter}
        onChange={setFilter}
      />
      <div className="max-h-[min(320px,calc(var(--visual-viewport-height)*0.45))] min-h-0 overflow-auto rounded-md border border-border p-3">
        {loading ? (
          <div className="flex flex-col gap-2" aria-busy>
            <span className="sr-only">
              Loading Datadog teams, services, and notebooks
            </span>
            {[0, 1, 2].map((row) => (
              <div key={row} className="flex h-5 items-center gap-2">
                <Skeleton className="size-4.5 shrink-0" />
                <SkeletonText
                  className="min-w-0 flex-1 text-sm"
                  boneClassName="h-3.5 w-48"
                />
              </div>
            ))}
          </div>
        ) : catalogQuery.isError ? (
          <InlineAlert variant="error">
            {catalogQuery.error instanceof Error
              ? catalogQuery.error.message
              : "Could not load the Datadog lists. Try again."}
          </InlineAlert>
        ) : (
          <div className="flex flex-col gap-4">
            {lists.map(({ key, title, catalog, fallback }) => {
              const selected = selection[key]
              // A selected item stays in the list, so the user can clear it.
              const options = [
                ...selected
                  .filter((id) => !catalog.some((option) => option.id === id))
                  .map((id) => ({ id, name: fallback(id) })),
                ...catalog.filter(
                  ({ id, name }) =>
                    selected.includes(id) ||
                    name.toLowerCase().includes(needle),
                ),
              ]
              return (
                <CheckboxGroup
                  key={key}
                  label={title}
                  value={selected}
                  onChange={(picked) => pick(key, picked)}
                >
                  {options.length ? (
                    options.map((option) => (
                      <Checkbox key={option.id} value={option.id}>
                        <span className="min-w-0 truncate">{option.name}</span>
                      </Checkbox>
                    ))
                  ) : (
                    <p className="type-body text-muted-foreground">
                      None found.
                    </p>
                  )}
                </CheckboxGroup>
              )
            })}
          </div>
        )}
      </div>
      {data?.truncated ? (
        <p className="type-body text-muted-foreground">
          Datadog has more items than this list shows. To add one of them, edit
          the source file in the Workspace repository.
        </p>
      ) : null}
      {/* A failed load shows its error alone: the user cannot select now. */}
      {empty && !catalogQuery.isError ? (
        <p className="type-body text-muted-foreground">
          Select at least one team, service, or notebook.
        </p>
      ) : null}
      <ScopeLimitAlert
        schema={datadogSourceScopeSchema}
        scope={toScope(selection)}
      />
    </section>
  )
}

/** Datadog source UI: teams, services, and notebooks. */
export const datadogSourceUi: SourceProviderUi = {
  Icon: DatadogMark,
  ScopeEditor: DatadogScopeEditor,
}
