import { IconBrandOffice } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  type SharePointSourceScope,
  sharePointSourceScopeSchema,
} from "backend/domain/workspace-sources/providers/sharepoint"
import { useState } from "react"
import { Form } from "react-aria-components"

import { Button } from "@/components/ui/Button"
import { Checkbox } from "@/components/ui/Checkbox"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { ExternalLink } from "@/components/ui/ExternalLink"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Select, SelectItem } from "@/components/ui/Select"
import { useSkeletonHold } from "@/components/ui/Skeleton"
import { TextField } from "@/components/ui/TextField"
import { TitleBlock } from "@/components/ui/TitleBlock"
import {
  fetchSharePointFolders,
  fetchSharePointSite,
  sharePointConnectorKeys,
} from "@/features/connectors/queries/sharepoint-connector"
import { retryQuery } from "@/lib/api-result"

import type {
  SourceProviderUi,
  SourceScopeEditorProps,
} from "../source-provider-ui"
import { ScopeLimitAlert } from "./ScopeLimitAlert"
import { ScopeListBox } from "./ScopeListBox"
import { ScopeListSkeleton } from "./ScopeListSkeleton"

type SelectedSite = SharePointSourceScope["sites"][number]
type SelectedLibrary = SelectedSite["libraries"][number]

/** A name goes into the source file, and the schema has a cap. */
const shortName = (name: string) => name.trim().slice(0, 64).trim()

const WHOLE_LIBRARY = "whole-library"

/**
 * Select the SharePoint sites of a source: the user pastes the address of each
 * site, and then selects its pages and its document libraries. Microsoft gives
 * no list of the granted sites. When a site has no grant, the editor shows what
 * a SharePoint administrator must do.
 */
export function SharePointScopeEditor(props: SourceScopeEditorProps) {
  const { orgSlug, connectionId, initialScope, onChange, label } = props
  const queryClient = useQueryClient()
  const [sites, setSites] = useState<SelectedSite[]>(() => {
    const initial = sharePointSourceScopeSchema.safeParse(initialScope)
    return initial.success ? initial.data.sites : []
  })
  const [address, setAddress] = useState("")
  const update = (next: SelectedSite[]) => {
    setSites(next)
    const parsed = sharePointSourceScopeSchema.safeParse({ sites: next })
    onChange(parsed.success ? parsed.data : null)
  }
  const add = useMutation({
    mutationFn: (site: string) =>
      fetchSharePointSite(orgSlug, connectionId, site),
    onSuccess: (result) => {
      const { site } = result
      if (!site) return
      queryClient.setQueryData(
        sharePointConnectorKeys.site(orgSlug, connectionId, site.id),
        result,
      )
      setAddress("")
      if (sites.some(({ id }) => id === site.id)) return
      update([
        ...sites,
        {
          id: site.id,
          name: shortName(site.name),
          pages: true,
          libraries: site.libraries.map(({ id, name }) => ({
            id,
            name: shortName(name),
          })),
        },
      ])
    },
  })
  const heading = label ? `SharePoint sites for ${label}` : "SharePoint sites"

  return (
    <section aria-label={heading} className="flex flex-col gap-related">
      <TitleBlock
        size="step"
        title={heading}
        description="ctxpipe copies the published pages and the text of the documents. Everyone in the Workspace can read them, and git keeps every version."
      />
      <Form
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
        onSubmit={(event) => {
          event.preventDefault()
          if (address.trim()) add.mutate(address.trim())
        }}
      >
        <TextField
          className="min-w-0 flex-1"
          label="Site address"
          placeholder="https://acme.sharepoint.com/sites/handbook"
          value={address}
          onChange={setAddress}
        />
        <Button
          type="submit"
          variant="secondary"
          isPending={add.isPending}
          isDisabled={!address.trim()}
        >
          Add site
        </Button>
      </Form>
      {add.isError ? (
        <InlineAlert variant="error">{add.error.message}</InlineAlert>
      ) : null}
      {add.data && !add.data.site ? (
        <GrantInstructions applicationId={add.data.applicationId} />
      ) : null}
      {sites.length ? (
        <ScopeListBox isTall>
          <ul aria-label="SharePoint sites" className="flex flex-col gap-4">
            {sites.map((site) => (
              <SiteRow
                key={site.id}
                orgSlug={orgSlug}
                connectionId={connectionId}
                site={site}
                onChange={(next) =>
                  update(
                    next
                      ? sites.map((item) => (item.id === site.id ? next : item))
                      : sites.filter((item) => item.id !== site.id),
                  )
                }
              />
            ))}
          </ul>
        </ScopeListBox>
      ) : (
        <p className="type-body text-muted-foreground">
          Add at least one site.
        </p>
      )}
      {sites.some((site) => !site.pages && site.libraries.length === 0) ? (
        <InlineAlert variant="error">
          Select the pages or a document library of each site, or remove the
          site.
        </InlineAlert>
      ) : null}
      <ScopeLimitAlert schema={sharePointSourceScopeSchema} scope={{ sites }} />
    </section>
  )
}

/** What a SharePoint administrator must do before ctxpipe can read a site. */
function GrantInstructions(props: { applicationId: string }) {
  return (
    <InlineAlert variant="warning" title="ctxpipe cannot read this site yet">
      <div className="flex flex-col gap-related">
        <p>
          A SharePoint administrator must grant the site to ctxpipe with the
          role <code className="font-mono">read</code> and this application ID.
          The connected account must also be able to open the site. See{" "}
          <ExternalLink href="https://docs.ctxpipe.ai/docs/connections/source-connectors/sharepoint#grant-a-site">
            how to grant a site
          </ExternalLink>
          . Then add the site again.
        </p>
        <CopyableBlock
          label="Application ID"
          value={props.applicationId}
          copyAriaLabel="Copy the application ID"
          copiedAriaLabel="Application ID copied"
        />
      </div>
    </InlineAlert>
  )
}

/** One selected site, with its pages and its document libraries. */
function SiteRow(props: {
  orgSlug: string
  connectionId: string
  site: SelectedSite
  /** Gives the new selection, or null when the user removes the site. */
  onChange: (site: SelectedSite | null) => void
}) {
  const { orgSlug, connectionId, site, onChange } = props
  const siteQuery = useQuery({
    queryKey: sharePointConnectorKeys.site(orgSlug, connectionId, site.id),
    queryFn: () => fetchSharePointSite(orgSlug, connectionId, site.id),
    retry: retryQuery,
  })
  const loading = useSkeletonHold(siteQuery.isPending)
  const catalog = siteQuery.data?.site?.libraries ?? []
  const selectedOf = (id: string) =>
    site.libraries.find((library) => library.id === id)
  // A selected library stays in the list, so the user can always clear it.
  const listed = [
    ...site.libraries.filter(
      ({ id }) => !catalog.some((library) => library.id === id),
    ),
    ...catalog,
  ]
  return (
    <li className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-4">
        <h4 className="type-label min-w-0 break-words text-foreground">
          {site.name}
        </h4>
        <Button
          variant="quiet"
          size="sm"
          aria-label={`Remove ${site.name}`}
          onPress={() => onChange(null)}
        >
          Remove
        </Button>
      </div>
      <Checkbox
        aria-label={`Pages of ${site.name}`}
        isSelected={site.pages}
        onChange={(pages) => onChange({ ...site, pages })}
      >
        Pages
      </Checkbox>
      {loading ? (
        <ScopeListSkeleton label={`Loading the libraries of ${site.name}`} />
      ) : (
        listed.map(({ id, name }) => (
          <LibraryRow
            key={id}
            orgSlug={orgSlug}
            connectionId={connectionId}
            siteName={site.name}
            name={name}
            library={selectedOf(id)}
            onChange={(library) =>
              onChange({
                ...site,
                libraries: !library
                  ? site.libraries.filter((item) => item.id !== id)
                  : selectedOf(id)
                    ? site.libraries.map((item) =>
                        item.id === id ? library : item,
                      )
                    : [...site.libraries, library],
              })
            }
            fallback={{ id, name: shortName(name) }}
          />
        ))
      )}
      {siteQuery.isError ? (
        <InlineAlert variant="error">
          {siteQuery.error instanceof Error
            ? siteQuery.error.message
            : "Could not load the SharePoint site. Try again."}
        </InlineAlert>
      ) : siteQuery.data && !siteQuery.data.site ? (
        <GrantInstructions applicationId={siteQuery.data.applicationId} />
      ) : null}
    </li>
  )
}

/** One document library. A selected library also shows its folder. */
function LibraryRow(props: {
  orgSlug: string
  connectionId: string
  siteName: string
  name: string
  /** Set when the library is selected. */
  library: SelectedLibrary | undefined
  /** What a click on the checkbox selects. */
  fallback: SelectedLibrary
  onChange: (library: SelectedLibrary | null) => void
}) {
  const { orgSlug, connectionId, library, fallback, name, onChange } = props
  const foldersQuery = useQuery({
    queryKey: sharePointConnectorKeys.folders(
      orgSlug,
      connectionId,
      fallback.id,
    ),
    queryFn: () => fetchSharePointFolders(orgSlug, connectionId, fallback.id),
    enabled: library !== undefined,
    retry: retryQuery,
  })
  const found = foldersQuery.data ?? []
  const folder = library?.folder
  // The saved folder stays in the list, also when it is not at the top.
  const folders = [
    ...(folder && !found.some(({ id }) => id === folder.id) ? [folder] : []),
    ...found,
  ]
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <Checkbox
          className="min-w-0"
          aria-label={`${name} of ${props.siteName}`}
          isSelected={library !== undefined}
          onChange={(selected) => onChange(selected ? fallback : null)}
        >
          <span className="min-w-0 truncate">{name}</span>
        </Checkbox>
        {library && !foldersQuery.isError ? (
          <Select
            className="shrink-0 pl-6.5 sm:w-48 sm:pl-0"
            aria-label={`Folder of ${name}`}
            isDisabled={foldersQuery.isPending}
            selectedKey={folder?.id ?? WHOLE_LIBRARY}
            onSelectionChange={(key) => {
              const next = folders.find(({ id }) => id === key)
              onChange({
                id: library.id,
                name: library.name,
                ...(next && {
                  folder: { id: next.id, name: shortName(next.name) },
                }),
              })
            }}
          >
            {[{ id: WHOLE_LIBRARY, name: "All folders" }, ...folders].map(
              (item) => (
                <SelectItem key={item.id} id={item.id}>
                  {item.name}
                </SelectItem>
              ),
            )}
          </Select>
        ) : null}
      </div>
      {library && foldersQuery.isError ? (
        <div className="pl-6.5">
          <InlineAlert
            variant="error"
            framed={false}
            actionsPlacement="end"
            actions={
              <Button
                variant="quiet"
                size="sm"
                aria-label={`Load the folders of ${name} again`}
                isPending={foldersQuery.isFetching}
                onPress={() => void foldersQuery.refetch()}
              >
                Try again
              </Button>
            }
          >
            Could not load the folders.{" "}
            {folder ? `Only ${folder.name} is` : "All folders are"} selected.
          </InlineAlert>
        </div>
      ) : null}
    </div>
  )
}

/** SharePoint source UI: the pages and the libraries of selected sites. */
export const sharePointSourceUi: SourceProviderUi = {
  Icon: IconBrandOffice,
  ScopeEditor: SharePointScopeEditor,
}
