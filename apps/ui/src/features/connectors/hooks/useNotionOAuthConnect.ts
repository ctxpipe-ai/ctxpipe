import HyperDX from "@hyperdx/browser"
import { useQueryClient } from "@tanstack/react-query"
import { useRef, useState } from "react"
import { toast } from "sonner"

import { openCenteredPopup, useWatchPopupClose } from "@/lib/popup"

import {
  fetchNotionOAuthStart,
  NotionOAuthNotConfiguredError,
} from "../queries/notion-connector"
import {
  fetchOrgConnections,
  orgConnectionsKeys,
} from "../queries/org-connections"
import {
  clearOAuthPopupResult,
  useOAuthPopupResult,
} from "./useOAuthPopupResult"

type Finished = (result: { connectionId?: string }) => void

export function useNotionOAuthConnect(orgSlug: string) {
  const queryClient = useQueryClient()
  const watchPopupClose = useWatchPopupClose()
  const [busy, setBusy] = useState(false)
  // The open popup and its caller. Null once the flow has a result.
  const flowRef = useRef<{ popup: Window; onFinished: Finished } | null>(null)

  /** End the flow one time, with the first result that arrives. */
  const endFlow = () => {
    const flow = flowRef.current
    flowRef.current = null
    setBusy(false)
    flow?.popup.close()
    return flow?.onFinished
  }
  const refreshConnections = async () => {
    await queryClient.invalidateQueries({
      queryKey: orgConnectionsKeys.list(orgSlug),
    })
    return queryClient.fetchQuery({
      queryKey: orgConnectionsKeys.list(orgSlug),
      queryFn: () => fetchOrgConnections(orgSlug),
    })
  }

  const readSavedResult = useOAuthPopupResult({
    provider: "notion",
    orgSlug,
    isEnabled: busy,
    onConnected: (connectionId) => {
      const onFinished = endFlow()
      if (!onFinished) return
      void refreshConnections().then(() => {
        HyperDX.addAction("connector_connect", { connector: "notion" })
        onFinished({ connectionId })
      })
    },
    onError: (error) => {
      const onFinished = endFlow()
      if (!onFinished) return
      toast.error(error)
      onFinished({})
    },
  })

  /** The popup closed. Without a saved result, use the newest connection. */
  const handleClosed = () => {
    if (readSavedResult()) return
    const onFinished = endFlow()
    if (!onFinished) return
    void refreshConnections().then((items) => {
      const latestNotion = items
        .filter((item) => item.type === "notion")
        .sort(
          (a, b) =>
            new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
        )[0]
      onFinished({ connectionId: latestNotion?.id })
    })
  }

  const start = (input: {
    connectionId: string
    onFinished: Finished
    onNotConfigured?: () => void
  }) => {
    clearOAuthPopupResult("notion")
    setBusy(true)
    void (async () => {
      try {
        const { authorizationUrl } = await fetchNotionOAuthStart(
          orgSlug,
          input.connectionId,
        )
        const popup = openCenteredPopup(authorizationUrl, {
          name: "ctxpipe-notion-connect",
          width: 1120,
          height: 780,
        })
        if (!popup) {
          setBusy(false)
          return
        }
        flowRef.current = { popup, onFinished: input.onFinished }
        watchPopupClose(popup, handleClosed)
      } catch (error) {
        setBusy(false)
        if (error instanceof NotionOAuthNotConfiguredError) {
          input.onNotConfigured?.()
          return
        }
        toast.error(
          error instanceof Error ? error.message : "Failed to connect Notion",
        )
        input.onFinished({})
      }
    })()
  }

  return { start, busy }
}
