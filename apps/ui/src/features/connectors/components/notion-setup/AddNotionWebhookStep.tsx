"use client"

import { useQuery } from "@tanstack/react-query"

import { Button } from "@/components/ui/Button"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { SpinnerLine } from "@/components/ui/spinner"
import { TitleBlock } from "@/components/ui/TitleBlock"

import { displayOAuthCallbackUrl } from "../../lib/display-oauth-callback-url"
import {
  fetchNotionOauthApp,
  notionConnectorKeys,
} from "../../queries/notion-connector"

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
        <CopyableBlock
          value={webhookUrl}
          wrap
          copyAriaLabel="Copy event URL"
          copiedAriaLabel="Event URL copied"
        />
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
          <CopyableBlock
            value={verificationToken}
            wrap
            copyAriaLabel="Copy verification token"
            copiedAriaLabel="Verification token copied"
          />
        </div>
      ) : (
        // `pl-1` puts the spinner on the axis of the 18 px step markers, and
        // `gap-4` puts the text on the text edge of the step labels.
        <SpinnerLine className="gap-4 pl-1">
          Waiting for Notion to send a verification token to that URL...
        </SpinnerLine>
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
