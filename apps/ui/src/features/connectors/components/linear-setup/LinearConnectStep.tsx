"use client"

import { useMutation } from "@tanstack/react-query"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { TitleBlock } from "@/components/ui/TitleBlock"

import { openOAuthPopup } from "../../hooks/useOAuthPopupResult"
import { fetchLinearOAuthStart } from "../../queries/linear-connector"

type LinearConnectStepProps = {
  orgSlug: string
  connectionId?: string
}

/**
 * The Linear setup step where the person authorizes read-only access to a
 * Linear workspace in a popup.
 */
export function LinearConnectStep({
  orgSlug,
  connectionId,
}: LinearConnectStepProps) {
  const connectMutation = useMutation({
    mutationFn: async () => {
      const { authorizationUrl } = await fetchLinearOAuthStart(
        orgSlug,
        connectionId,
      )
      openOAuthPopup("linear", authorizationUrl)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Connect Linear"
        description="Authorize read-only access to the Linear workspace you want ctxpipe to mirror. A new window will open for approval."
      />
      <Button
        variant="primary"
        className="rounded-md"
        isPending={connectMutation.isPending}
        onPress={() => connectMutation.mutate()}
      >
        Connect Linear
      </Button>
    </div>
  )
}
