"use client"

import { useQuery } from "@tanstack/react-query"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Spinner } from "@/components/ui/spinner"
import { TitleBlock } from "@/components/ui/TitleBlock"

import { displayOAuthCallbackUrl } from "../../lib/display-oauth-callback-url"
import {
  fetchNotionOauthApp,
  notionConnectorKeys,
} from "../../queries/notion-connector"
import { CopyableUrl } from "../CopyableUrl"

type AddNotionWebhookStepProps = {
  orgSlug: string
  connectionId: string
  onContinue: () => void
}

/**
 * The Notion setup step where the admin adds a webhook with the given event
 * URL to the Notion OAuth app, so that Notion changes sync live.
 */
export function AddNotionWebhookStep({
  orgSlug,
  connectionId,
  onContinue,
}: AddNotionWebhookStepProps) {
  const meta = useQuery({
    queryKey: notionConnectorKeys.oauthApp(orgSlug, connectionId),
    queryFn: () => fetchNotionOauthApp(orgSlug, connectionId),
    refetchInterval: (query) => {
      const data = query.state.data
      if (data && !data.webhookVerificationToken) return 2000
      return false
    },
  })
  const webhookUrl = displayOAuthCallbackUrl(meta.data?.webhookUrl)
  const verificationToken = meta.data?.webhookVerificationToken ?? null
  const canContinue = Boolean(verificationToken)

  return (
    <div className="space-y-related">
      <div className="space-y-pair">
        <TitleBlock
          size="step"
          title="Add the webhook"
          description={
            <>
              In the same Notion OAuth app, open the{" "}
              <strong className="font-medium text-foreground">Webhooks</strong>{" "}
              tab and add a webhook. Paste this event URL into{" "}
              <strong className="font-medium text-foreground">
                Webhook URL
              </strong>
              :
            </>
          }
        />
        <CopyableUrl url={webhookUrl} label="event URL" />
      </div>
      {verificationToken ? (
        <div className="space-y-pair">
          <p className="type-body text-muted-foreground">
            Paste this{" "}
            <strong className="font-medium text-foreground">
              Verification token
            </strong>{" "}
            into Notion&apos;s{" "}
            <strong className="font-medium text-foreground">
              Verify subscription
            </strong>{" "}
            dialog, then click{" "}
            <strong className="font-medium text-foreground">
              Verify subscription
            </strong>
            .
          </p>
          <CopyableUrl url={verificationToken} label="verification token" />
        </div>
      ) : (
        <div className="flex items-start gap-3">
          {/* The spinner centers on the axis of the step markers (18 px)
              and on the first line of the text. */}
          <span className="flex w-4.5 shrink-0 justify-center">
            <span className="cap-icon text-sm text-muted-foreground">
              <Spinner className="size-full" />
            </span>
          </span>
          <p className="type-body text-muted-foreground">
            Waiting for Notion to send a verification token to that URL...
          </p>
        </div>
      )}
      {meta.isError ? (
        <InlineAlert variant="error" title="Could not load webhook settings">
          {meta.error instanceof Error
            ? meta.error.message
            : "Try again in a moment."}
        </InlineAlert>
      ) : null}
      <Button
        variant="primary"
        className="rounded-md"
        isDisabled={!canContinue}
        onPress={onContinue}
      >
        Continue
      </Button>
    </div>
  )
}
