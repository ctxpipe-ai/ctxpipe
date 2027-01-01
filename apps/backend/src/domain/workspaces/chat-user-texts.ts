import { ORG_RUNNING_SANDBOX_LIMIT } from "./chat-lifecycle.js"

/** What a chat shows when no sandbox is free. */
export const SANDBOX_CAPACITY_TEXTS = {
  deploy:
    "All chat sandboxes are in use right now. Try again in a few minutes.",
  organization: `Workspace chat is at capacity: your organization already has ${ORG_RUNNING_SANDBOX_LIMIT} chats running. Try again in a few minutes, after an idle chat stops.`,
} as const

/** What a chat shows when the model ends its turn with no answer. */
export const EMPTY_ANSWER_TEXT =
  "The model ended its turn without an answer. Send a message to continue."
