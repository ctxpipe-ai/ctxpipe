import { useQuery } from "@tanstack/react-query"
import { datadogSourceScopeSchema } from "backend/domain/workspace-sources/providers/datadog"
import { useState } from "react"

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
import { CatalogScopePicker } from "./CatalogScopePicker"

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
  const catalogQuery = useQuery({
    queryKey: datadogConnectorKeys.catalog(orgSlug, connectionId),
    queryFn: () => fetchDatadogCatalog(orgSlug, connectionId),
    retry: retryQuery,
  })
  const { teams = [], services = [], notebooks = [] } = catalogQuery.data ?? {}
  const named = (names: string[]) => names.map((name) => ({ id: name, name }))
  const group = (key: keyof Selection) => ({
    value: selection[key],
    onChange: (value: string[]) => {
      const next = { ...selection, [key]: value }
      setSelection(next)
      const parsed = datadogSourceScopeSchema.safeParse(toScope(next))
      onChange(parsed.success ? parsed.data : null)
    },
  })
  const items = "Datadog teams, services, and notebooks"

  return (
    <CatalogScopePicker
      heading={label ? `${items} for ${label}` : items}
      description="A team syncs its services, monitors, and SLOs. A service syncs with its monitors and SLOs. Only definitions sync, not metrics, logs, or alert states."
      items={items}
      shortItems="teams, services, and notebooks"
      label={label}
      query={catalogQuery}
      groups={[
        {
          ...group("teams"),
          name: "Teams",
          catalog: named(teams),
          fallback: (id) => id,
        },
        {
          ...group("services"),
          name: "Services",
          catalog: named(services),
          fallback: (id) => id,
        },
        {
          ...group("notebooks"),
          name: "Notebooks",
          catalog: notebooks.map(({ id, name }) => ({ id: String(id), name })),
          fallback: (id) => `Notebook ${id}`,
        },
      ]}
      emptyHint="Select at least one team, service, or notebook."
      note={
        catalogQuery.isSuccess ? (
          <p className="type-body text-muted-foreground">
            The list has the teams that own a service, and at most 1,000
            services and notebooks. You can add other names in the source file.
          </p>
        ) : null
      }
      schema={datadogSourceScopeSchema}
      scope={toScope(selection)}
    />
  )
}

/** Datadog source UI: teams, services, and notebooks. */
export const datadogSourceUi: SourceProviderUi = {
  Icon: DatadogMark,
  ScopeEditor: DatadogScopeEditor,
}
