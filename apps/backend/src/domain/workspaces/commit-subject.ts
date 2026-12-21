import { chat } from "@tanstack/ai"

import { oneShotThreadId } from "../../lib/oneShotThreadId.js"
import { fallbackCommitSubject } from "./write-jobs.js"

export function commitSubjectPrompt(input: {
  repoName: string
  trigger?: string
  fileNames: readonly string[]
}): string {
  const names = input.fileNames.slice(0, 12).join(", ")
  return [
    "Write one git commit subject line.",
    `Repository: ${input.repoName}`,
    input.trigger ? `Trigger: ${input.trigger}` : null,
    names ? `Changed files (names only): ${names}` : null,
    "Style: ctxpipe - Knowledge update of <repo> from <trigger>.",
    "No newlines. No file bodies. Under 200 characters.",
  ]
    .filter(Boolean)
    .join("\n")
}

export async function invokeCommitSubjectModel(
  prompt: string,
): Promise<string> {
  const { getModel } = await import("../../retrieval/services/modelProvider.js")
  // The fast tier of the operator's provider: a model ID in code would
  // point at one provider (CTX-2079).
  // A low effort keeps a reasoning model of the tier inside the deadline.
  const model = getModel("fast", {
    effort: "low",
    name: "workspace.commit-subject",
  })
  const cancellation = new AbortController()
  // A whole-response deadline (the call does not stream). Normal answers take
  // up to about 5 s; 15 s keeps them and still ends a hung call.
  const deadline = setTimeout(
    () =>
      cancellation.abort(
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
      ),
    15_000,
  )
  try {
    const { text } = await chat({
      adapter: model,
      threadId: oneShotThreadId("workspace.commit-subject"),
      messages: [{ role: "user", content: prompt }],
      abortController: cancellation,
      stream: false,
    })
    return text
  } finally {
    clearTimeout(deadline)
  }
}

export async function generateCommitSubject(input: {
  repoName: string
  trigger?: string
  fileNames: readonly string[]
  generate?: (prompt: string) => Promise<string>
}): Promise<string> {
  const fallback = fallbackCommitSubject({
    repoName: input.repoName,
    trigger: input.trigger,
  })
  const generate = input.generate ?? invokeCommitSubjectModel
  try {
    const raw = await generate(commitSubjectPrompt(input))
    const subject = raw.trim()
    return subject &&
      subject !== "New conversation" &&
      subject.length < 200 &&
      !/[\r\n]/.test(subject)
      ? subject
      : fallback
  } catch {
    return fallback
  }
}
