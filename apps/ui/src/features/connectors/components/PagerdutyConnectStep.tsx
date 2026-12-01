"use client"

import { useMutation } from "@tanstack/react-query"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"

import { fetchPagerdutyOAuthStart } from "../queries/pagerduty-connector"
import { SetupStepHeading } from "./SetupStepHeading"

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
    mutationFn: () => fetchPagerdutyOAuthStart(orgSlug, connectionId),
    onSuccess: ({ authorizationUrl }) => {
      const popup = window.open(
        authorizationUrl,
        "ctxpipe-pagerduty-oauth",
        "popup,width=640,height=760",
      )
      if (!popup) {
        toast.error("Allow pop-ups for this site, then try again.")
      }
    },
    onError: (error: Error) => toast.error(error.message),
  })

  return (
    <div className="space-y-related">
      <SetupStepHeading
        title="Connect PagerDuty"
        description={
          <>
            {revoked
              ? "PagerDuty authorization is revoked; reconnect the account."
              : "Authorize read-only access to the PagerDuty account you want ctxpipe to mirror. A new window will open for approval."}
          </>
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
