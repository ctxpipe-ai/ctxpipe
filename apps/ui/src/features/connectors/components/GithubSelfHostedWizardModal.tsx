"use client"

import HyperDX from "@hyperdx/browser"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

import { Dialog } from "@/components/ui/Dialog"
import { Modal } from "@/components/ui/Modal"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { GithubSelfHostedCredentialsStep } from "@/features/connectors/components/github-setup/steps/GithubSelfHostedCredentialsStep"
import {
  createGithubDraftPlaceholder,
  githubConnectorKeys,
  patchGithubDraftConnection,
} from "@/features/connectors/queries/github-connector"
import { orgConnectionsKeys } from "@/features/connectors/queries/org-connections"
import { client } from "@/lib/api"
import { githubAppInstallUrl } from "@/lib/github-app-url"
import { generateGithubWebhookSecret } from "@/lib/github-webhook-secret"
import {
  beginGithubPopupFlow,
  clearGithubPopupFlow,
  GITHUB_DRAFT_CONNECTION_KEY,
  GITHUB_POPUP_NAME,
  type GithubSetupPopupResult,
  handleGithubSetupPopupResult,
  openCenteredPopup,
  setGithubSetupOrgHint,
  useWatchPopupClose,
  withGithubPopupState,
} from "@/lib/popup"

type GithubSelfHostedWizardModalProps = {
  orgSlug: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onDraftCreated?: (args: { connectionId: string }) => void
  onInstallPopupSettled?: (result: GithubSetupPopupResult) => void
  /**
   * Hide the modal when jumping to the GitHub install popup. Prefer this over
   * `onOpenChange(false)` so parents don’t treat the handoff as a user dismiss/cancel.
   */
  onHandoffClose?: () => void
}

/**
 * Connects a GitHub App that the admin creates on a self-hosted deployment. It
 * reserves a draft connection and collects the App ID, slug and private key,
 * then opens the GitHub install popup. Closing it before the save deletes the
 * draft.
 */
export function GithubSelfHostedWizardModal({
  orgSlug,
  isOpen,
  onOpenChange,
  onDraftCreated,
  onInstallPopupSettled,
  onHandoffClose,
}: GithubSelfHostedWizardModalProps) {
  const queryClient = useQueryClient()
  const watchPopupClose = useWatchPopupClose()
  const credentialsSavedRef = useRef(false)
  const openGitHubInstallRef = useRef<() => void>(() => {})

  const [githubAppId, setGithubAppId] = useState("")
  const [appSlug, setAppSlug] = useState("")
  const [privateKey, setPrivateKey] = useState("")
  const [webhookSecret, setWebhookSecret] = useState(() =>
    generateGithubWebhookSecret(),
  )
  const [connectionId, setConnectionId] = useState<string | null>(null)
  const [reservedWebhookUrl, setReservedWebhookUrl] = useState<string | null>(
    null,
  )

  const placeholderMutation = useMutation({
    mutationFn: () => createGithubDraftPlaceholder(orgSlug),
    onSuccess: (data) => {
      setConnectionId(data.id)
      setReservedWebhookUrl(data.webhookUrl)
      onDraftCreated?.({ connectionId: data.id })
      void queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
    },
    onError: (e: Error) => {
      toast.error(e.message)
    },
  })

  const patchDraftMutation = useMutation({
    mutationFn: () => {
      if (connectionId == null) {
        throw new Error("Connector is not reserved yet")
      }
      return patchGithubDraftConnection(orgSlug, {
        connectionId,
        githubAppId: githubAppId.trim(),
        appSlug: appSlug.trim(),
        privateKey,
        webhookSecret,
      })
    },
    onSuccess: () => {
      credentialsSavedRef.current = true
      void queryClient.invalidateQueries({
        queryKey: orgConnectionsKeys.list(orgSlug),
      })
      void queryClient.invalidateQueries({
        queryKey: githubConnectorKeys.allInstallationForOrg(orgSlug),
      })
      openGitHubInstallRef.current()
    },
    onError: (e: Error) => {
      toast.error(e.message)
    },
  })

  const reset = useCallback(() => {
    credentialsSavedRef.current = false
    placeholderMutation.reset()
    patchDraftMutation.reset()
    setGithubAppId("")
    setAppSlug("")
    setPrivateKey("")
    setWebhookSecret(generateGithubWebhookSecret())
    setConnectionId(null)
    setReservedWebhookUrl(null)
  }, [placeholderMutation, patchDraftMutation])

  const openGitHubInstall = useCallback(() => {
    const slug = appSlug.trim()
    if (!slug) {
      toast.error("App slug is missing")
      return
    }
    try {
      localStorage.setItem(GITHUB_DRAFT_CONNECTION_KEY, connectionId ?? "")
      setGithubSetupOrgHint(orgSlug)
      const popupFlowNonce = beginGithubPopupFlow()
      const url = withGithubPopupState(
        githubAppInstallUrl(slug),
        popupFlowNonce,
      )
      if (onHandoffClose) {
        onHandoffClose()
      } else {
        onOpenChange(false)
      }
      const popup = openCenteredPopup(url, {
        name: GITHUB_POPUP_NAME,
        width: 1120,
        height: 780,
      })
      if (popup) {
        watchPopupClose(popup, () => {
          void (async () => {
            const result = await handleGithubSetupPopupResult(
              orgSlug,
              queryClient,
            )
            if (result.status === "registered") {
              HyperDX.addAction("connector_connect", { connector: "github" })
              toast.success("GitHub installation linked.")
            }
            onInstallPopupSettled?.(result)
            localStorage.removeItem(GITHUB_DRAFT_CONNECTION_KEY)
            reset()
          })()
        })
      } else {
        clearGithubPopupFlow()
      }
    } catch {
      toast.error("Invalid GitHub App slug")
    }
  }, [
    appSlug,
    connectionId,
    orgSlug,
    onHandoffClose,
    onOpenChange,
    onInstallPopupSettled,
    queryClient,
    watchPopupClose,
    reset,
  ])

  openGitHubInstallRef.current = openGitHubInstall

  useEffect(() => {
    if (!isOpen) return
    if (connectionId != null) return
    if (placeholderMutation.isPending || placeholderMutation.isSuccess) return
    void placeholderMutation.mutate()
  }, [isOpen, connectionId, placeholderMutation])

  const closeAndMaybeDeleteDraft = useCallback(
    (open: boolean) => {
      if (!open) {
        const id = connectionId
        const saved = credentialsSavedRef.current
        if (id != null && !saved) {
          void (async () => {
            await client[":orgSlug"].api.v1.github.installation.$delete({
              param: { orgSlug },
              query: { connectionId: id },
            })
            await queryClient.invalidateQueries({
              queryKey: orgConnectionsKeys.list(orgSlug),
            })
          })()
        }
        credentialsSavedRef.current = false
        reset()
      }
      onOpenChange(open)
    },
    [connectionId, orgSlug, onOpenChange, queryClient, reset],
  )

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={closeAndMaybeDeleteDraft}
      isDismissable
      className="max-w-[min(92vw,640px)]"
    >
      <Dialog className="space-y-group">
        <TitleBlock
          size="dialog"
          title="Connect your GitHub App"
          description={
            <>
              Follow the numbered steps on GitHub to register the app. The{" "}
              <strong className="font-medium text-foreground">
                Payload URL
              </strong>{" "}
              for your webhook is reserved below; copy the generated{" "}
              <strong className="font-medium text-foreground">
                webhook secret
              </strong>{" "}
              into GitHub. Then enter{" "}
              <strong className="font-medium text-foreground">App ID</strong>,{" "}
              <strong className="font-medium text-foreground">slug</strong>, and{" "}
              <strong className="font-medium text-foreground">
                private key
              </strong>{" "}
              here.{" "}
              <strong className="font-medium text-foreground">
                Install App
              </strong>{" "}
              stores your credentials and opens GitHub so you can install the
              app.
            </>
          }
        />
        <GithubSelfHostedCredentialsStep
          githubAppId={githubAppId}
          setGithubAppId={setGithubAppId}
          appSlug={appSlug}
          setAppSlug={setAppSlug}
          privateKey={privateKey}
          setPrivateKey={setPrivateKey}
          generatedWebhookSecret={webhookSecret}
          payloadUrl={reservedWebhookUrl}
          payloadUrlLoading={
            connectionId == null &&
            !placeholderMutation.isError &&
            !placeholderMutation.isSuccess
          }
          payloadUrlError={
            placeholderMutation.isError
              ? (placeholderMutation.error as Error).message
              : null
          }
          draftPending={patchDraftMutation.isPending}
          saveDisabled={connectionId == null || placeholderMutation.isError}
          onSubmit={() => patchDraftMutation.mutate()}
          onCancel={() => closeAndMaybeDeleteDraft(false)}
        />
      </Dialog>
    </Modal>
  )
}
