import { useQuery } from "@tanstack/react-query"
import { granolaSourceScopeSchema } from "backend/domain/workspace-sources/providers/granola"
import { type ReactNode, useState } from "react"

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
import { GranolaMark } from "@/features/connectors/components/GranolaMark"
import {
  fetchGranolaFolders,
  granolaConnectorKeys,
} from "@/features/connectors/queries/granola-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

/**
 * Select the Granola folders of a source. ctxpipe syncs the meeting summaries
 * of each folder and its subfolders. The selection is the privacy limit, so
 * there is no choice for all folders.
 */
export function GranolaScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const [selected, setSelected] = useState<string[]>(() => {
    const parsed = granolaSourceScopeSchema.safeParse(initialScope)
    return parsed.success ? parsed.data.folders : []
  })
  const [filter, setFilter] = useState("")
  const foldersQuery = useQuery({
    queryKey: granolaConnectorKeys.folders(orgSlug, connectionId),
    queryFn: () => fetchGranolaFolders(orgSlug, connectionId),
    retry: retryQuery,
  })
  const loading = useSkeletonHold(foldersQuery.isPending)
  const folders = foldersQuery.data?.items ?? []
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const needle = filter.trim().toLowerCase()
  // A selected folder stays in the list when the filter hides it, or when the
  // key cannot read it, so the user can always see and clear it.
  const listed = [
    ...selected
      .filter((id) => !byId.has(id))
      .map((id) => ({ id, title: id, included: false })),
    ...folders
      .map(({ id, name, parentId }) => {
        const parent = parentId ? byId.get(parentId) : undefined
        return {
          id,
          title: parent ? `${parent.name} / ${name}` : name,
          included: parentId !== null && selected.includes(parentId),
        }
      })
      .sort((a, b) => a.title.localeCompare(b.title))
      .filter(
        ({ id, title }) =>
          selected.includes(id) || title.toLowerCase().includes(needle),
      ),
  ]
  const included = listed
    .filter((folder) => folder.included)
    .map((folder) => folder.id)
  const update = (ids: string[]) => {
    // A subfolder comes with its parent, so the source does not list it too.
    const next = ids.filter((id) => {
      const parentId = byId.get(id)?.parentId
      return !included.includes(id) && !(parentId && ids.includes(parentId))
    })
    setSelected(next)
    const parsed = granolaSourceScopeSchema.safeParse({ folders: next })
    onChange(parsed.success ? parsed.data : null)
  }
  const heading = label ? `Granola folders for ${label}` : "Granola folders"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="ctxpipe syncs the meeting summaries of each folder and its subfolders. It starts with the last 90 days. Transcripts and private notes never sync."
      />
      <InlineAlert variant="warning">
        Everyone who can read this Workspace can read the summaries in the
        folders that you select, also people with no access to them in Granola.
      </InlineAlert>
      <SearchField
        aria-label={`Filter Granola folders for ${label ?? "this source"}`}
        placeholder="Filter folders"
        value={filter}
        onChange={setFilter}
      />
      <FolderList
        loading={loading}
        loadingLabel="Loading Granola folders"
        error={
          foldersQuery.isError
            ? foldersQuery.error instanceof Error
              ? foldersQuery.error.message
              : "Could not load Granola folders. Try again."
            : null
        }
        empty={
          listed.length > 0
            ? null
            : folders.length > 0
              ? "No folder matches the filter."
              : "The API key can read no folders. Create a folder in Granola, or give the key access to a space that has one."
        }
      >
        <CheckboxGroup
          aria-label="Granola folders"
          value={[...selected, ...included]}
          onChange={update}
        >
          {listed.map((folder) => (
            <Checkbox
              key={folder.id}
              value={folder.id}
              // Not disabled: the user must be able to read what syncs.
              isReadOnly={folder.included}
            >
              <span className="min-w-0 truncate">{folder.title}</span>
              {folder.included ? (
                <span className="shrink-0 text-muted-foreground">Included</span>
              ) : null}
            </Checkbox>
          ))}
        </CheckboxGroup>
      </FolderList>
      {/* A failed load shows its error alone: the user cannot select now. */}
      {selected.length === 0 && !foldersQuery.isError ? (
        <p className="type-body text-muted-foreground">
          Select at least one folder.
        </p>
      ) : null}
      <ScopeLimitAlert
        schema={granolaSourceScopeSchema}
        scope={{ folders: selected }}
      />
    </section>
  )
}

/** The folder list, with its loading, error and empty states. */
function FolderList(props: {
  loading: boolean
  /** What a screen reader hears while the list loads. */
  loadingLabel: string
  /** The message of a failed load. It shows in place of the list. */
  error: string | null
  /** The message of an empty list, or null when the list has items. */
  empty: ReactNode
  children: ReactNode
}) {
  if (props.error && !props.loading)
    return <InlineAlert variant="error">{props.error}</InlineAlert>
  return (
    <div className="max-h-[min(280px,calc(var(--visual-viewport-height)*0.4))] min-h-0 overflow-auto rounded-md border border-border p-3">
      {props.loading ? (
        <div className="flex flex-col gap-2" aria-busy>
          <span className="sr-only">{props.loadingLabel}</span>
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
      ) : props.empty ? (
        <p className="type-body text-muted-foreground">{props.empty}</p>
      ) : (
        props.children
      )}
    </div>
  )
}

/** Granola source UI: a filtered list of the folders that the key can read. */
export const granolaSourceUi: SourceProviderUi = {
  Icon: GranolaMark,
  ScopeEditor: GranolaScopeEditor,
}
