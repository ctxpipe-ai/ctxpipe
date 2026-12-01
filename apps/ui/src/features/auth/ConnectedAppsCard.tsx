import { IconPlugConnected, IconTrash } from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"

import { Button } from "@/components/ui/Button"
import { Card, CardContent, CardEmpty, CardHeader } from "@/components/ui/Card"
import { Dialog } from "@/components/ui/Dialog"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Modal } from "@/components/ui/Modal"
import { SkeletonButton, useSkeletonHold } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { betterAuthShellClassNames } from "@/features/auth/betterAuthShellClassNames"
import {
  OrganizationPicker,
  OrganizationPickerSkeleton,
  SkeletonCapLine,
} from "@/features/auth/OrganizationPicker"
import { userClient } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"
import { useListOrganizations } from "@/lib/auth-client"
import { asSentence } from "@/lib/sentence"
import { cn } from "@/lib/utils"
import { useHyperDxScreenError } from "@/providers/HyperDxProvider"

type ConnectedApp = Awaited<ReturnType<typeof fetchConnectedApps>>[number]

async function fetchConnectedApps() {
  const res = await userClient.api.v1.me["connected-apps"].$get()
  const body = await readApiJson(res, {
    message: "Could not load connected apps",
  })
  return body.apps
}

const connectedAppsQueryKey = ["me", "connected-apps"] as const

const SCOPE_LABEL: Record<string, string> = {
  "ctxpipe:read": "Read",
  "ctxpipe:write": "Changes",
}

function scopeSummary(scopes: string[]): string {
  const labels = scopes.flatMap((scope) => SCOPE_LABEL[scope] ?? [])
  return labels.length > 0 ? labels.join(" and ") : "Sign-in only"
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "Request failed"
}

/**
 * The OAuth grants of the user: which orgs each client can reach. The user
 * edits the orgs or revokes the grant with no new connection in the client.
 */
export function ConnectedAppsCard() {
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState<ConnectedApp | null>(null)
  const [revoking, setRevoking] = useState<ConnectedApp | null>(null)

  const appsQuery = useQuery({
    queryKey: connectedAppsQueryKey,
    queryFn: fetchConnectedApps,
  })

  const saveMutation = useMutation({
    mutationFn: async (input: { id: string; organizationIds: string[] }) => {
      const res = await userClient.api.v1.me["connected-apps"][
        ":consentId"
      ].organizations.$put({
        param: { consentId: input.id },
        json: { organizationIds: input.organizationIds },
      })
      await readApiJson(res, {
        message: "Could not save the organizations",
      })
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: connectedAppsQueryKey })
      setEditing(null)
    },
  })

  const revokeMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await userClient.api.v1.me["connected-apps"][
        ":consentId"
      ].$delete({ param: { consentId: id } })
      // The message of an answer with no error text: the cause, not the
      // title of the alert again.
      // A 404: the app was revoked already, so the revoke is done.
      await readApiJson(res, {
        emptyOn: [404],
        empty: undefined,
        message: "The server had an error",
      })
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: connectedAppsQueryKey })
      setRevoking(null)
    },
  })

  useHyperDxScreenError(appsQuery.error ? "connected_apps_load_failed" : null)

  const loading = useSkeletonHold(appsQuery.isPending)
  const apps = appsQuery.data ?? []

  return (
    <div className="flex w-full min-w-0 flex-col gap-related">
      <Card
        className={cn(
          betterAuthShellClassNames.card?.base,
          "ring-0 [&>span[aria-hidden]]:hidden",
        )}
      >
        <CardHeader
          title="Connected apps"
          description="Apps that you connected to ctxpipe with OAuth, for example an MCP client. Each app can reach only the organizations you select."
        />
        <CardContent>
          {loading ? (
            // The box of the app list: the same card border, padding and gap.
            <div aria-hidden className="flex flex-col gap-2">
              {[1, 2].map((row) => (
                <div
                  key={row}
                  className="flex flex-col gap-3 rounded-md border border-transparent p-3 sm:flex-row sm:items-center"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-pair">
                    <SkeletonCapLine
                      textRole="type-label"
                      boneClassName="h-2.5 w-40 max-w-full"
                    />
                    <SkeletonCapLine
                      textRole="type-meta"
                      boneClassName="h-2 w-56 max-w-full"
                    />
                  </div>
                  {/* The two buttons of a loaded row: Edit organizations, Revoke. */}
                  <div className="flex shrink-0 items-center gap-2">
                    <SkeletonButton label="Edit organizations" />
                    <SkeletonButton
                      label="Revoke"
                      icon={<IconTrash aria-hidden />}
                    />
                  </div>
                </div>
              ))}
            </div>
          ) : appsQuery.error ? (
            <InlineAlert variant="error" title="Could not load connected apps">
              {errorText(appsQuery.error)}. Refresh the page and try again.
            </InlineAlert>
          ) : apps.length === 0 ? (
            <CardEmpty
              icon={IconPlugConnected}
              title="No connected apps"
              description="When you allow an app on the consent page, it shows here."
            />
          ) : (
            <ul aria-label="Connected apps" className="flex flex-col gap-2">
              {apps.map((app) => {
                const name = app.clientName || app.clientId
                return (
                  <li
                    key={app.id}
                    className="flex flex-col gap-3 rounded-md border border-border p-3 sm:flex-row sm:items-center"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-pair">
                      {/* The name wraps, so that it keeps the cap trim. */}
                      <p className="type-label wrap-anywhere">{name}</p>
                      <p className="type-meta text-muted-foreground">
                        {scopeSummary(app.scopes)}
                        <span className="mx-1.5 text-zinc-600">·</span>
                        {app.organizations.length > 0 ? (
                          <span className="font-mono">
                            {app.organizations
                              .map((org) => org.slug)
                              .join(", ")}
                          </span>
                        ) : (
                          "No organizations"
                        )}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {app.legacy ? (
                        <p className="max-w-48 type-meta text-muted-foreground">
                          Reconnect to choose more organizations
                        </p>
                      ) : (
                        <Button
                          variant="outline"
                          className="rounded-md"
                          aria-label={`Edit organizations of ${name}`}
                          onPress={() => {
                            saveMutation.reset()
                            setEditing(app)
                          }}
                        >
                          Edit organizations
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        className="rounded-md"
                        aria-label={`Revoke ${name}`}
                        onPress={() => {
                          revokeMutation.reset()
                          setRevoking(app)
                        }}
                      >
                        <IconTrash aria-hidden />
                        Revoke
                      </Button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {editing ? (
        <EditOrganizationsModal
          app={editing}
          isPending={saveMutation.isPending}
          error={saveMutation.error ? errorText(saveMutation.error) : null}
          onClose={() => {
            if (!saveMutation.isPending) setEditing(null)
          }}
          onSave={(organizationIds) =>
            saveMutation.mutate({ id: editing.id, organizationIds })
          }
        />
      ) : null}

      {revoking ? (
        <RevokeModal
          name={revoking.clientName || revoking.clientId}
          isPending={revokeMutation.isPending}
          error={revokeMutation.error ? errorText(revokeMutation.error) : null}
          onClose={() => {
            if (!revokeMutation.isPending) setRevoking(null)
          }}
          onRevoke={() => revokeMutation.mutate(revoking.id)}
        />
      ) : null}
    </div>
  )
}

function EditOrganizationsModal(props: {
  app: ConnectedApp
  isPending: boolean
  error: string | null
  onClose: () => void
  onSave: (organizationIds: string[]) => void
}) {
  const { app, isPending, error, onClose, onSave } = props
  const { data: organizations, isPending: organizationsPending } =
    useListOrganizations()
  const [value, setValue] = useState(() =>
    app.organizations.map((org) => org.id),
  )
  const name = app.clientName || app.clientId
  return (
    <Modal
      isOpen
      isDismissable={!isPending}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Dialog>
        <div className="flex flex-col gap-group">
          <TitleBlock
            size="dialog"
            title={<>Organizations for {name}</>}
            description="The app can reach only the organizations you select. The change applies to its next call."
          />
          {error ? <InlineAlert variant="error">{error}</InlineAlert> : null}
          {organizationsPending ? (
            <OrganizationPickerSkeleton />
          ) : (
            <OrganizationPicker
              organizations={(organizations ?? []).map(
                ({ id, name: orgName, slug }) => ({ id, name: orgName, slug }),
              )}
              value={value}
              onChange={setValue}
            />
          )}
          <div className="flex justify-end gap-2">
            <Button
              variant="quiet"
              className="rounded-md"
              isDisabled={isPending}
              onPress={onClose}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              className="rounded-md"
              isDisabled={isPending || value.length === 0}
              isPending={isPending}
              onPress={() => onSave(value)}
            >
              Save
            </Button>
          </div>
        </div>
      </Dialog>
    </Modal>
  )
}

/**
 * Confirm a revoke. The dialog stays open until the request settles: it
 * closes on success and shows the error on failure.
 */
function RevokeModal(props: {
  name: string
  isPending: boolean
  error: string | null
  onClose: () => void
  onRevoke: () => void
}) {
  const { name, isPending, error, onClose, onRevoke } = props
  return (
    <Modal
      isOpen
      isDismissable={!isPending}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Dialog role="alertdialog">
        <div className="flex flex-col gap-group">
          <TitleBlock
            size="dialog"
            title={<>Revoke {name}?</>}
            description="The app loses access at once. To use it again, connect it again."
          />
          {error ? (
            <InlineAlert variant="error" title="The app still has access">
              {asSentence(error)} Try again.
            </InlineAlert>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button
              variant="quiet"
              className="rounded-md"
              isDisabled={isPending}
              onPress={onClose}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="rounded-md"
              isPending={isPending}
              isDisabled={isPending}
              onPress={onRevoke}
            >
              Revoke app
            </Button>
          </div>
        </div>
      </Dialog>
    </Modal>
  )
}
