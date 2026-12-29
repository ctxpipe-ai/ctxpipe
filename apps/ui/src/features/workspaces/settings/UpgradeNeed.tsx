import type { ReactNode } from "react"

import { Button } from "@/components/ui/Button"
import {
  upgradeBlockedCopy,
  upgradeDescription,
  upgradeFailedTitle,
} from "@/features/workspace-upgrades/upgrade-copy"
import {
  upgradeFailedItemPrompt,
  upgradeFailureCopy,
} from "@/features/workspace-upgrades/upgrade-failure"
import { UpgradeAction } from "@/features/workspace-upgrades/UpgradeAction"

import { NeedItem } from "./NeedItem"
import type { WorkspaceNeed } from "./workspace-needs"

/** An upgrade that waits for the user: start it, merge it, or run it again. */
export function UpgradeNeed(props: {
  orgSlug: string
  workspaceSlug: string
  need: Extract<WorkspaceNeed, { kind: "upgrade" }>
  /** The format that ctxpipe read last. */
  formatVersion: number | null
  variant: "primary" | "secondary"
  agentButton: (prompt: string) => ReactNode
  onShowDetails: () => void
}) {
  const { variant, onShowDetails } = props
  const { item, accessBack } = props.need
  const action = (
    <UpgradeAction
      orgSlug={props.orgSlug}
      workspaceSlug={props.workspaceSlug}
      item={item}
      variant={variant}
    />
  )
  switch (item.status) {
    case "pr_open":
      return (
        <NeedItem
          title={`Merge the pull request: ${item.title}`}
          action={
            item.pullRequest ? (
              <Button
                variant={variant}
                size="sm"
                href={item.pullRequest.url}
                target="_blank"
                rel="noreferrer"
              >
                Open pull request
              </Button>
            ) : (
              action
            )
          }
          onShowDetails={onShowDetails}
        >
          <p>
            Nothing changes until you merge it on GitHub. ctxpipe does the rest
            after the merge, and this page updates by itself.
          </p>
        </NeedItem>
      )
    case "failed": {
      const failure = item.failure
        ? upgradeFailureCopy(item.failure, accessBack)
        : null
      return (
        <NeedItem
          title={upgradeFailedTitle(item)}
          action={
            (failure?.agent
              ? props.agentButton(upgradeFailedItemPrompt(item))
              : null) ?? action
          }
          onShowDetails={onShowDetails}
        >
          <p>
            {failure
              ? `${failure.reason} ${failure.action}`
              : (item.failureReason ?? "ctxpipe gives no reason.")}
          </p>
        </NeedItem>
      )
    }
    case "blocked": {
      const blocked = upgradeBlockedCopy(item, props.formatVersion, accessBack)
      return (
        <NeedItem
          title={blocked.title}
          action={action}
          onShowDetails={onShowDetails}
        >
          <p>{blocked.body}</p>
        </NeedItem>
      )
    }
    default:
      return (
        <NeedItem
          title={item.title}
          action={action}
          onShowDetails={onShowDetails}
        >
          <p>{upgradeDescription(item)}</p>
        </NeedItem>
      )
  }
}
