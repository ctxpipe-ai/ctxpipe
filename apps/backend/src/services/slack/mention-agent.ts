import type { Env } from "../../config/env.js"
import {
  type CaptureWorkspaceLink,
  captureWorkspaceLinks,
  isMentionModelConfigured,
  selectMentionIntent,
} from "../connectors/mention-capture.js"
import {
  SLACK_CAPTURE_STATUS_CAPTURED,
  SLACK_CAPTURE_STATUS_FAILED,
  SLACK_MENTION_CAPABILITY_REPLY,
} from "./client.js"
import type { SlackCaptureResult } from "./sync.js"

type SlackMentionErrorCode =
  | SlackCaptureResult["errorCode"]
  | "model_not_configured"
  /** No Workspace has a Slack source with the channel (ADR-050). */
  | "no_source"

export type SlackMentionAgentResult =
  | {
      kind: "captured"
      capture: SlackCaptureResult
      /** The Workspaces that got the thread through their sources. */
      workspaces?: CaptureWorkspaceLink[]
    }
  | { kind: "capability" }
  | {
      kind: "failed"
      errorCode?: SlackMentionErrorCode
      error?: string
    }

export const slackCaptureWorkspaceLinks = captureWorkspaceLinks

/** Slack mrkdwn treats `&`, `<` and `>` as control characters. */
function escapeSlackText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
}

export function stripSlackMentionText(text: string | undefined): string {
  return (text ?? "")
    .replace(/<@[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

export const isSlackModelConfigured = isMentionModelConfigured

export function formatSlackMentionStatusText(
  result: SlackMentionAgentResult,
): string {
  if (result.kind === "capability") {
    return SLACK_MENTION_CAPABILITY_REPLY
  }
  if (result.kind === "captured") {
    const captured = result.capture
    const links = result.workspaces ?? []
    const done = links.length
      ? `Engineering context captured into ${links
          .map((link) => `<${link.url}|${escapeSlackText(link.name)}>`)
          .join(", ")}.`
      : SLACK_CAPTURE_STATUS_CAPTURED
    const base = captured.githubUrl
      ? `${done} <${captured.githubUrl}|View in GitHub>`
      : done
    if (captured.truncated) {
      return `${base} Thread was truncated to the oldest 500 messages.`
    }
    return base
  }
  switch (result.errorCode) {
    case "not_in_channel":
      return "Capture failed: invite the bot to this channel, then mention it again."
    case "github_protected_branch":
      return "Capture failed: the context repository branch is protected, so ctxpipe cannot commit."
    case "repo_missing":
      return "Capture failed: the context repository is missing or is not linked to GitHub."
    case "model_not_configured":
      return "Capture failed: this deployment has no model configured (set MODEL_PROVIDER*)."
    case "dm_not_supported":
      return "Capture failed: direct messages are not supported."
    case "missing_scope":
      return "Capture failed: the ctxpipe Slack app needs more permissions to read this channel. Reinstall Slack."
    case "channel_archived":
      return "Capture failed: this channel is archived."
    case "no_source":
      return "Nothing captured: no Workspace has this channel. Add the channel to a Slack source in the Workspace settings. If that opens a pull request, merge it. Then mention me again."
    default:
      return result.error
        ? `${SLACK_CAPTURE_STATUS_FAILED} ${result.error}`
        : SLACK_CAPTURE_STATUS_FAILED
  }
}

export const selectSlackMentionIntent = (input: {
  env: Env
  connectionId: string
  mentionText?: string
}) =>
  selectMentionIntent({
    env: input.env,
    connectionId: input.connectionId,
    chat: { id: "slack", label: "Slack" },
    text: stripSlackMentionText(input.mentionText),
  })
