import type { CaptureWorkspaceLink } from "../connectors/mention-capture.js"

/** What a mention gave. It holds no text of a message. */
export type TeamsCaptureOutcome =
  | {
      kind: "captured"
      threadPath: string
      isCut: boolean
      /** The ids of the Workspaces that got the thread. */
      workspaces: string[]
    }
  | { kind: "capability" }
  | {
      kind: "failed"
      errorCode:
        | "no_source"
        | "needs_thread"
        | "reconnect"
        | "channel_not_open"
        | "app_not_allowed"
        | "rate_limit"
        | "no_answer"
        | "mention_gone"
        | "model_not_configured"
        | "capture_failed"
    }

export const TEAMS_ANSWER_WORKING = "ctxpipe agent working…"
export const TEAMS_ANSWER_NOT_BOUND =
  "This team is not connected to ctxpipe, so I saved nothing. An owner of the team can connect it: open Connectors in ctxpipe and add Microsoft Teams."

const FAILURES: Record<
  Extract<TeamsCaptureOutcome, { kind: "failed" }>["errorCode"],
  string
> = {
  no_source:
    "Nothing captured: no Workspace has this channel. Add the channel to a Microsoft Teams source in the Workspace settings. If that opens a pull request, merge it. Then mention me again.",
  needs_thread:
    "Capture only works in the replies of a post. Reply to the post that you want to keep, and mention me there.",
  reconnect:
    "Capture failed: Microsoft does not accept the ctxpipe connection any more. Ask an admin of ctxpipe to reconnect Microsoft Teams.",
  channel_not_open:
    "Capture failed: the account that connected ctxpipe cannot open this channel. Add that account to the channel, or ask an admin of ctxpipe to reconnect with another account.",
  app_not_allowed:
    "Capture failed: Microsoft does not let ctxpipe read this thread. The first post can be deleted, or the app does not have its permission. Ask a team owner to install the ctxpipe app again and to accept the permission.",
  rate_limit:
    "Capture failed: Microsoft limits the requests now. Mention me again in a few minutes.",
  no_answer:
    "Capture failed: Microsoft Teams does not answer now. Mention me again in a few minutes.",
  mention_gone:
    "Nothing captured: the message that mentioned me was deleted or changed. Mention me again to capture this thread.",
  model_not_configured:
    "Capture failed: this deployment has no model configured (set MODEL_PROVIDER*). Mention me with no other text to capture without a model.",
  capture_failed: "Capture failed. Mention me again.",
}

const escaped = (text: string) => text.replace(/[\\`*_[\]<>#&]/g, "\\$&")

/** The answer in the thread, as Markdown. */
export function teamsAnswer(
  outcome: TeamsCaptureOutcome,
  /** The links to a captured thread. */
  workspaces: readonly CaptureWorkspaceLink[] = [],
): string {
  if (outcome.kind === "capability")
    return "I can capture this thread into your Workspace. Ask me to capture it, or mention me with no other text. For other questions, see the [ctxpipe docs](https://docs.ctxpipe.ai)."
  if (outcome.kind === "failed") return FAILURES[outcome.errorCode]
  const links = workspaces
    .map(({ name, url }) => `[${escaped(name)}](${url})`)
    .join(", ")
  return [
    links
      ? `Thread captured into ${links}. Everyone in the Workspace can read it.`
      : "Thread captured.",
    ...(outcome.isCut
      ? ["The thread is very long, so I kept only a part of its replies."]
      : []),
  ].join(" ")
}
