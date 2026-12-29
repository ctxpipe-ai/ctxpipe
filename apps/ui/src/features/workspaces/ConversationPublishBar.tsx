import { InlineAlert } from "@/components/ui/InlineAlert"
import { chatColumnClassName } from "@/features/chat/chat-column"
import { cn } from "@/lib/utils"

import {
  ConversationCtaActions,
  type ConversationCtaChrome,
  publishButtonsFor,
} from "./WorkspaceChatChrome"

/** Where the changes are now, and the step that brings them to the Workspace. */
function nextStepText(cta: ConversationCtaChrome): string | null {
  if (cta.commitPush.pending) return "Syncing your changes to GitHub…"
  if (cta.pullRequest.pending) return "Opening a pull request…"
  const buttons = publishButtonsFor(cta)
  if (buttons.sync)
    return buttons.pullRequest === "show"
      ? "The pull request does not have your latest changes. Sync them to GitHub."
      : "These changes are only in this chat. Sync them to GitHub."
  if (buttons.pullRequest === "create")
    return "These changes are on GitHub. Create a pull request to add them to the Workspace."
  if (buttons.pullRequest === "show")
    return "These changes are in the pull request. Merge it to add them to the Workspace."
  return null
}

/**
 * The next publish step of a conversation, above the composer: a line that
 * says where the changes are, with the same Sync, Create PR and Show PR
 * buttons as the conversation header. When a step fails, the line gives the
 * cause until the user tries again or sends a message. It is empty when there
 * is nothing to publish.
 */
export function ConversationPublishBar(props: { cta: ConversationCtaChrome }) {
  const { error } = props.cta
  const text = nextStepText(props.cta)
  if (!text && !error) return null
  const actions = text ? (
    <ConversationCtaActions cta={props.cta} secondary />
  ) : null
  return (
    // The same column as the composer below it.
    <section aria-label="Publish your changes" className="shrink-0 px-3 pb-2">
      {/* `InlineAlert` has no neutral variant, and its frame has other insets.
          This line belongs to the composer, so it has the surface, the ring
          and the insets of the composer, also with an error in it. */}
      <div
        className={cn(
          "mx-auto rounded-md p-3 pl-4 ring-1",
          chatColumnClassName,
          error
            ? "bg-red-950/35 ring-red-500/40"
            : "bg-zinc-900/80 ring-white/[0.08]",
        )}
      >
        {error ? (
          <InlineAlert
            variant="error"
            framed={false}
            actions={actions}
            actionsPlacement="end"
          >
            {error}
          </InlineAlert>
        ) : (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-related">
            <p className="type-body min-w-0 flex-1 basis-64 text-foreground">
              {text}
            </p>
            {actions}
          </div>
        )}
      </div>
    </section>
  )
}
