import { IconBrandGoogleDrive } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  type GoogleDriveSourceScope,
  googleDriveSourceScopeSchema,
} from "backend/domain/workspace-sources/providers/google-drive"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { Checkbox } from "@/components/ui/Checkbox"
import { CheckboxGroup } from "@/components/ui/CheckboxGroup"
import { InlineAlert } from "@/components/ui/InlineAlert"
import {
  Skeleton,
  SkeletonText,
  useSkeletonHold,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { pickGoogleDriveFiles } from "@/features/connectors/lib/google-picker"
import {
  addGoogleDriveFiles,
  fetchGoogleDriveFiles,
  fetchGoogleDrivePickerToken,
  googleDriveConnectorKeys,
} from "@/features/connectors/queries/google-drive-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"

type SelectedFile = GoogleDriveSourceScope["files"][number]

/**
 * Select the Google Drive files of a source. The list has the files that were
 * picked for the connection. The person who connected the account can pick
 * more files in the Google Picker.
 */
export function GoogleDriveScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState<SelectedFile[]>(() => {
    const initial = googleDriveSourceScopeSchema.safeParse(initialScope)
    return initial.success ? initial.data.files : []
  })
  const filesKey = googleDriveConnectorKeys.files(orgSlug, connectionId)
  const filesQuery = useQuery({
    queryKey: filesKey,
    queryFn: () => fetchGoogleDriveFiles(orgSlug, connectionId),
    retry: retryQuery,
  })
  const loading = useSkeletonHold(filesQuery.isPending)
  const update = (files: SelectedFile[]) => {
    setSelected(files)
    const parsed = googleDriveSourceScopeSchema.safeParse({ files })
    onChange(parsed.success ? parsed.data : null)
  }
  /** Keeps the title of a selected file: it names the folder of the file. */
  const select = (
    ids: string[],
    files: ReadonlyArray<{ id: string; name: string }>,
  ) =>
    update(
      ids.flatMap((id) => {
        const kept = selected.find((file) => file.id === id)
        if (kept) return [kept]
        const file = files.find((candidate) => candidate.id === id)
        return file
          ? [{ id, title: file.name.trim().slice(0, 200).trim() || "Untitled" }]
          : []
      }),
    )
  const pick = useMutation({
    mutationFn: async () => {
      const fileIds = await pickGoogleDriveFiles(
        await fetchGoogleDrivePickerToken(orgSlug, connectionId),
      )
      return fileIds.length
        ? {
            fileIds,
            ...(await addGoogleDriveFiles(orgSlug, connectionId, fileIds)),
          }
        : null
    },
    onSuccess: (result) => {
      if (!result) return
      const { fileIds, refused: _refused, ...picked } = result
      queryClient.setQueryData(filesKey, picked)
      select(
        [...new Set([...selected.map((file) => file.id), ...fileIds])],
        picked.files,
      )
    },
  })
  const files = filesQuery.data?.files ?? []
  // A selected file that is not in the list stays, so the user can clear it.
  const options = [
    ...selected
      .filter(({ id }) => !files.some((file) => file.id === id))
      .map(({ id, title }) => ({ id, name: title })),
    ...files,
  ]
  const heading = label
    ? `Google Drive files for ${label}`
    : "Google Drive files"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="ctxpipe copies the text of Google Docs, Google Slides, and the first sheet of Google Sheets. Everyone in the Workspace can read the picked files, and git keeps every version."
      />
      {filesQuery.isError ? (
        <InlineAlert variant="error">
          {filesQuery.error instanceof Error
            ? filesQuery.error.message
            : "Could not load the picked files. Try again."}
        </InlineAlert>
      ) : loading ? (
        <div
          className="flex flex-col gap-2 rounded-md border border-border p-3"
          aria-busy
        >
          <span className="sr-only">Loading the picked files</span>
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
      ) : options.length ? (
        <div className="max-h-[min(320px,calc(var(--visual-viewport-height)*0.45))] min-h-0 overflow-auto rounded-md border border-border p-3">
          <CheckboxGroup
            aria-label={heading}
            value={selected.map((file) => file.id)}
            onChange={(ids) => select(ids, files)}
          >
            {options.map((file) => (
              <Checkbox key={file.id} value={file.id}>
                <span className="min-w-0 truncate">{file.name}</span>
              </Checkbox>
            ))}
          </CheckboxGroup>
        </div>
      ) : (
        <p className="type-body text-muted-foreground">
          No files are picked for this connection yet.
        </p>
      )}
      {filesQuery.data?.canPick ? (
        <Button
          variant="secondary"
          className="self-start"
          isPending={pick.isPending}
          onPress={() => pick.mutate()}
        >
          Pick files in Google Drive
        </Button>
      ) : filesQuery.data ? (
        <p className="type-body text-muted-foreground">
          Only the person who connected this Google account can pick more files.
          Ask them, or add a connection with your own Google account.
        </p>
      ) : null}
      {pick.isError ? (
        <InlineAlert variant="error">{pick.error.message}</InlineAlert>
      ) : null}
      {pick.data?.refused.length ? (
        <InlineAlert variant="warning" title="Some files were not added">
          {[...new Set(pick.data.refused)].map((reason) => (
            <p key={reason}>ctxpipe cannot read a file: {reason}.</p>
          ))}
        </InlineAlert>
      ) : null}
      <ScopeLimitAlert
        schema={googleDriveSourceScopeSchema}
        scope={{ files: selected }}
      />
    </section>
  )
}

/** Google Drive source UI: the picked files. */
export const googleDriveSourceUi: SourceProviderUi = {
  Icon: IconBrandGoogleDrive,
  ScopeEditor: GoogleDriveScopeEditor,
}
