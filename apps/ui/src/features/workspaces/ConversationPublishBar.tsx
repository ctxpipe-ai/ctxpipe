import { InlineAlert } from "@/components/ui/InlineAlert"
import { chatColumnClassName } from "@/features/chat/chat-column"
import { cn } from "@/lib/utils"

import {
  ConversationCtaActions,
  type ConversationCtaChrome,
  conversationCtaChromePlan,
} from "./WorkspaceChatChrome"

/** Where the changes are now, and the step that brings them to the Workspace. */
function nextStepText(cta: ConversationCtaChrome): string | null {
  const plan = conversationCtaChromePlan(cta)
  if (plan.sync === "cta")
    return plan.pullRequest === "show"
      ? "The pull request does not have your latest changes. Sync them to GitHub."
      : "These changes are only in this chat. Sync them to GitHub."
  if (plan.pullRequest === "create")
    return "Create a pull request to add these changes to the Workspace."
  if (plan.pullRequest === "show")
    return "Merge the pull request to add these changes to the Workspace."
  return null
}

/**
 * The next publish step of a conversation, above the composer: a line that
 * says where the changes are, with the same Sync, Create PR and Show PR
 * buttons as the conversation header. When a step fails, the line gives the
 * cause until the user tries again. It is empty when there is nothing to
 * publish.
 */
export function ConversationPublishBar(props: { cta: ConversationCtaChrome }) {
  const text = nextStepText(props.cta)
  if (!text) return null
  const actions = <ConversationCtaActions cta={props.cta} secondary />
  return (
    // The same column as the composer below it.
    <section aria-label="Publish your changes" className="shrink-0 px-3 pb-2">
      <div className={cn("mx-auto", chatColumnClassName)}>
        {props.cta.error ? (
          <InlineAlert variant="error" actions={actions} actionsPlacement="end">
            {props.cta.error}
          </InlineAlert>
        ) : (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md bg-zinc-900/80 py-2 pr-3 pl-4 text-sm ring-1 ring-white/[0.08]">
            <p className="min-w-0 flex-1 basis-56 text-muted-foreground">
              {text}
            </p>
            {actions}
          </div>
        )}
      </div>
    </section>
  )
}
