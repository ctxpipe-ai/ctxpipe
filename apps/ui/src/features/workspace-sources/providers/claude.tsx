import { useInfiniteQuery } from "@tanstack/react-query"
import {
  type ClaudeSourceScope,
  claudeSourceScopeSchema,
} from "backend/domain/workspace-sources/providers/claude"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { Checkbox } from "@/components/ui/Checkbox"
import { CheckboxGroup } from "@/components/ui/CheckboxGroup"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Radio, RadioGroup } from "@/components/ui/RadioGroup"
import { SearchField } from "@/components/ui/SearchField"
import { Select, SelectItem } from "@/components/ui/Select"
import { useSkeletonHold } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { ClaudeMark } from "@/features/connectors/components/ClaudeMark"
import {
  type ClaudeCatalog,
  claudeConnectorKeys,
  fetchClaudeCatalog,
} from "@/features/connectors/queries/claude-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"
import { ScopePickerList, ScopePickerSkeleton } from "./ScopePickerList"

type Selection = {
  /** Null until the user selects one. A single organization is the default. */
  organization: string | null
  mode: "all" | "list"
  artifacts: string[]
}

/** The organizations of all parts of the list, each one time. */
function joinedOrganizations(parts: readonly ClaudeCatalog[]) {
  const joined = new Map<
    string,
    ClaudeCatalog["organizations"][number]["artifacts"]
  >()
  for (const { organizations } of parts)
    for (const { id, artifacts } of organizations)
      joined.set(id, [...(joined.get(id) ?? []), ...artifacts])
  return [...joined].map(([id, artifacts]) => ({ id, artifacts }))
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
  const catalogQuery = useInfiniteQuery({
    queryKey: claudeConnectorKeys.catalog(orgSlug, connectionId),
    queryFn: ({ pageParam }) =>
      fetchClaudeCatalog(orgSlug, connectionId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next,
    retry: retryQuery,
  })
  const loading = useSkeletonHold(catalogQuery.isPending)
  const organizations = joinedOrganizations(catalogQuery.data?.pages ?? [])
  const nothingShared = organizations.every(
    ({ artifacts }) => artifacts.length === 0,
  )
  const only = organizations.length === 1 ? organizations[0]?.id : undefined
  const organization = selection.organization ?? only ?? null
  const shared =
    organizations.find(({ id }) => id === organization)?.artifacts ?? []

  const scopeOf = (next: Selection): Partial<ClaudeSourceScope> => ({
    organization: next.organization ?? only,
    ...(next.mode === "list" ? { artifacts: next.artifacts } : {}),
  })
  const update = (change: Partial<Selection>) => {
    // The organization stays when a later part of the list has another one.
    const next = { ...selection, organization, ...change }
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
  // Claude gives a large account in parts, and a part can hold no shared
  // artifact, so nothing is missing before the last part.
  const more = catalogQuery.hasNextPage ? (
    <Button
      variant="quiet"
      edge="start"
      className="self-start"
      isPending={catalogQuery.isFetchingNextPage}
      onPress={() => void catalogQuery.fetchNextPage()}
    >
      Show more artifacts
    </Button>
  ) : null
  // The admin can check the reach of the key also before anything is shared.
  const covered = organizations.length ? (
    <p className="type-body text-muted-foreground">
      The key gives artifacts of these Claude organizations:{" "}
      <code className="font-mono text-xs text-foreground">
        {organizations.map(({ id }) => id).join(", ")}
      </code>
      . An organization with no artifact does not show here.
    </p>
  ) : null
  const heading = label ? `Claude artifacts for ${label}` : "Claude artifacts"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="Only artifacts that are shared with the whole organization sync. Private artifacts and public links do not."
      />
      {loading ? (
        <ScopePickerSkeleton label="Loading Claude artifacts" />
      ) : catalogQuery.isError ? (
        <InlineAlert variant="error">
          {catalogQuery.error instanceof Error
            ? catalogQuery.error.message
            : "Could not load Claude artifacts. Try again."}
        </InlineAlert>
      ) : nothingShared && !selection.organization && more ? (
        <>
          <p className="type-body text-muted-foreground">
            No shared artifact in the first part of the list.
          </p>
          {covered}
          {more}
        </>
      ) : nothingShared && !selection.organization ? (
        <>
          <InlineAlert variant="warning">
            No artifact is shared with a whole organization. Share one in
            Claude, then open this step again.
          </InlineAlert>
          {covered}
        </>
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
              {organizations.map(({ id }) => (
                <SelectItem key={id} id={id} textValue={id}>
                  <span className="font-mono text-xs">{id}</span>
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
              <ScopePickerList>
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
                        <span
                          className={
                            name === id
                              ? "min-w-0 truncate font-mono text-xs"
                              : "min-w-0 truncate"
                          }
                        >
                          {name}
                        </span>
                        {/* A later part of the list can still have it. */}
                        {name === id && !catalogQuery.hasNextPage ? (
                          <span className="inline-flex shrink-0 items-center gap-2 font-mono text-xs text-muted-foreground">
                            <span
                              aria-hidden
                              className="size-1.5 rounded-full bg-amber-400"
                            />
                            Not shared any more, does not sync
                          </span>
                        ) : null}
                      </Checkbox>
                    ))}
                  </CheckboxGroup>
                )}
              </ScopePickerList>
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
          {more}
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
