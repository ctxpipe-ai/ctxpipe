"use client"

import { useMutation } from "@tanstack/react-query"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { TitleBlock } from "@/components/ui/TitleBlock"

import { openOAuthPopup } from "../hooks/useOAuthPopupResult"
import { fetchPagerdutyOAuthStart } from "../queries/pagerduty-connector"

type PagerdutyConnectStepProps = {
  orgSlug: string
  connectionId?: string
  revoked?: boolean
}

/**
 * The PagerDuty setup step where the person authorizes read-only access to a
 * PagerDuty account in a popup. With `revoked`, it asks the person to
 * reconnect.
 */
export function PagerdutyConnectStep({
  orgSlug,
  connectionId,
  revoked = false,
}: PagerdutyConnectStepProps) {
  const connectMutation = useMutation({
    mutationFn: async () => {
      const { authorizationUrl } = await fetchPagerdutyOAuthStart(
        orgSlug,
        connectionId,
      )
      openOAuthPopup("pagerduty", authorizationUrl)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  return (
    <div className="space-y-related">
      <TitleBlock
        size="step"
        title="Connect PagerDuty"
        description={
          revoked
            ? "PagerDuty authorization is revoked; reconnect the account."
            : "Authorize read-only access to the PagerDuty account you want ctxpipe to mirror. A new window will open for approval."
        }
      />
      <Button
        variant="primary"
        className="rounded-md"
        isPending={connectMutation.isPending}
        onPress={() => connectMutation.mutate()}
      >
        Connect PagerDuty
      </Button>
    </div>
  )
}
