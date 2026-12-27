import { useQuery } from "@tanstack/react-query"
import {
  type ClaudeSourceScope,
  claudeSourceScopeSchema,
} from "backend/domain/workspace-sources/providers/claude"
import { useState } from "react"

import { Checkbox } from "@/components/ui/Checkbox"
import { CheckboxGroup } from "@/components/ui/CheckboxGroup"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Radio, RadioGroup } from "@/components/ui/RadioGroup"
import { SearchField } from "@/components/ui/SearchField"
import { Select, SelectItem } from "@/components/ui/Select"
import {
  Skeleton,
  SkeletonText,
  useSkeletonHold,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { ClaudeMark } from "@/features/connectors/components/ClaudeMark"
import {
  claudeConnectorKeys,
  fetchClaudeCatalog,
} from "@/features/connectors/queries/claude-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

type Selection = {
  /** Null until the user selects one. A single organization is the default. */
  organization: string | null
  mode: "all" | "list"
  artifacts: string[]
}

/**
 * Select the Claude organization of a source, and all its shared artifacts or
 * a list of them. ctxpipe knows an organization only by its UUID, because the
 * endpoint with its name needs one more scope.
 */
export function ClaudeScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const [selection, setSelection] = useState<Selection>(() => {
    const initial = claudeSourceScopeSchema.safeParse(initialScope).data
    return {
      organization: initial?.organization ?? null,
      // A new source starts with a list, so that nobody adds all by accident.
      mode: initial && !initial.artifacts ? "all" : "list",
      artifacts: initial?.artifacts ?? [],
    }
  })
  const [filter, setFilter] = useState("")
  const catalogQuery = useQuery({
    queryKey: claudeConnectorKeys.catalog(orgSlug, connectionId),
    queryFn: () => fetchClaudeCatalog(orgSlug, connectionId),
    retry: retryQuery,
  })
  const loading = useSkeletonHold(catalogQuery.isPending)
  const organizations = catalogQuery.data?.organizations ?? []
  const only = organizations.length === 1 ? organizations[0]?.id : undefined
  const organization = selection.organization ?? only ?? null
  const shared =
    organizations.find(({ id }) => id === organization)?.artifacts ?? []

  const scopeOf = (next: Selection): Partial<ClaudeSourceScope> => ({
    organization: next.organization ?? only,
    ...(next.mode === "list" ? { artifacts: next.artifacts } : {}),
  })
  const update = (change: Partial<Selection>) => {
    const next = { ...selection, ...change }
    setSelection(next)
    const parsed = claudeSourceScopeSchema.safeParse(scopeOf(next))
    onChange(parsed.success ? parsed.data : null)
  }

  const needle = filter.trim().toLowerCase()
  // A selected artifact stays in the list when the filter hides it, or when
  // it is not shared any more, so the user can always see and clear it.
  const listed = [
    ...selection.artifacts
      .filter((id) => !shared.some((artifact) => artifact.id === id))
      .map((id) => ({ id, name: id })),
    ...shared.filter(
      ({ id, name }) =>
        selection.artifacts.includes(id) || name.toLowerCase().includes(needle),
    ),
  ]
  const heading = label ? `Claude artifacts for ${label}` : "Claude artifacts"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="Only artifacts that are shared with the whole organization sync. Private artifacts and public links do not."
      />
      {loading ? (
        <div className="flex flex-col gap-2" aria-busy>
          <span className="sr-only">Loading Claude artifacts</span>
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
            : "Could not load Claude artifacts. Try again."}
        </InlineAlert>
      ) : organizations.length === 0 && !organization ? (
        <InlineAlert variant="warning">
          No artifact is shared with a whole organization. Share one in Claude,
          then open this step again.
        </InlineAlert>
      ) : (
        <>
          {organizations.length > 1 ? (
            <Select
              label="Claude organization"
              description="Claude shows this ID in the organization settings."
              placeholder="Select an organization"
              selectedKey={organization}
              onSelectionChange={(key) =>
                update({ organization: String(key), artifacts: [] })
              }
            >
              {organizations.map(({ id, artifacts }) => (
                <SelectItem key={id} id={id} textValue={id}>
                  {id} ({artifacts.length} shared)
                </SelectItem>
              ))}
            </Select>
          ) : (
            <p className="type-body text-muted-foreground">
              Claude organization{" "}
              <code className="font-mono text-xs text-foreground">
                {organization}
              </code>
            </p>
          )}
          <RadioGroup
            label="Artifacts to sync"
            value={selection.mode}
            onChange={(mode) =>
              update({ mode: mode === "all" ? "all" : "list" })
            }
          >
            <Radio value="list">Selected artifacts</Radio>
            <Radio value="all">
              All artifacts shared with the organization, also new ones
            </Radio>
          </RadioGroup>
          {selection.mode === "list" && organization ? (
            <>
              <SearchField
                aria-label={`Filter Claude artifacts for ${label ?? "this source"}`}
                placeholder="Filter artifacts"
                value={filter}
                onChange={setFilter}
              />
              <div className="max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))] min-h-0 overflow-auto rounded-md border border-border p-3">
                {listed.length === 0 ? (
                  <p className="type-body text-muted-foreground">
                    No artifacts found.
                  </p>
                ) : (
                  <CheckboxGroup
                    aria-label="Claude artifacts"
                    value={selection.artifacts}
                    onChange={(ids) =>
                      // Keep the order of the selection, then add new picks.
                      update({
                        artifacts: [
                          ...selection.artifacts.filter((id) =>
                            ids.includes(id),
                          ),
                          ...ids.filter(
                            (id) => !selection.artifacts.includes(id),
                          ),
                        ],
                      })
                    }
                  >
                    {listed.map(({ id, name }) => (
                      <Checkbox key={id} value={id}>
                        <span className="min-w-0 truncate">{name}</span>
                      </Checkbox>
                    ))}
                  </CheckboxGroup>
                )}
              </div>
              {catalogQuery.data?.complete === false ? (
                <p className="type-body text-muted-foreground">
                  Claude has more artifacts than this list shows. You can add
                  other artifact IDs in the source file.
                </p>
              ) : null}
              {selection.artifacts.length === 0 ? (
                <p className="type-body text-muted-foreground">
                  Select at least one artifact.
                </p>
              ) : (
                <ScopeLimitAlert
                  schema={claudeSourceScopeSchema}
                  scope={scopeOf(selection)}
                />
              )}
            </>
          ) : null}
        </>
      )}
    </section>
  )
}

/** Claude source UI: an organization, and its shared artifacts. */
export const claudeSourceUi: SourceProviderUi = {
  Icon: ClaudeMark,
  ScopeEditor: ClaudeScopeEditor,
}
