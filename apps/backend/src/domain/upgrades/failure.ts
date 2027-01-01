import { GIT_REMOTE_ACCESS_MESSAGES } from "../../services/git/clone-tree.js"

/**
 * The class of a failed upgrade, for the failure card (CTX-895). The card
 * maps each code to a reason in plain words and one action, so a failure is
 * never a dead end. The upgrade and ingestion code writes fixed host
 * sentences, so the class comes from that text.
 */
export const UPGRADE_FAILURE_CODES = [
  "source_access",
  "workspace_write_access",
  "sandbox",
  "model",
  "publish_conflict",
  "timeout",
  "too_many_sources",
  "repository_too_large",
  "server_busy",
  "unknown",
] as const

type UpgradeFailureCode = (typeof UPGRADE_FAILURE_CODES)[number]

/** The step that failed. `null`: ctxpipe cannot tell. */
export const UPGRADE_FAILURE_STEPS = [
  "plan",
  "wait",
  "read_source",
  "ingest",
  "publish",
] as const

type UpgradeFailureStep = (typeof UPGRADE_FAILURE_STEPS)[number]

type UpgradeFailure = {
  code: UpgradeFailureCode
  step: UpgradeFailureStep | null
  /** The source repository of the failed step, when one failed. */
  repository: string | null
  /** The cause as ctxpipe recorded it: one line, with no credential and no stack trace. */
  summary: string
}

type FailureInput = {
  status: string
  failureReason: string | null
  repositories?: ReadonlyArray<{
    repository: string
    status: string
    report: readonly string[]
  }>
}

/**
 * The first rule that matches wins. `temporary`: a second run can pass with
 * no change by the user (CTX-896), so ctxpipe starts it again by itself, once.
 * A long wait for a turn or for a run is not temporary: the other ingestion
 * run of the source, or the slow run, still runs.
 */
const RULES: Array<{
  code: UpgradeFailureCode
  step: UpgradeFailureStep | null
  match: RegExp
  /**
   * What a failure of this class shows when its own text is not ours. The
   * text matches its own rule. A rule whose lines are all ours has none.
   */
  text?: string
  temporary?: true
}> = [
  // The fixed lines of a step that failed after its 3 attempts.
  {
    code: "timeout",
    step: "ingest",
    match: /failed after 3 attempts\. a step reached its time limit/,
    temporary: true,
  },
  {
    code: "model",
    step: "ingest",
    match: /failed after 3 attempts\. the model returned an error/,
    temporary: true,
  },
  // Steps with no known cause (a step of the sandbox or of the push).
  {
    code: "unknown",
    step: "ingest",
    match: /^\d+ ingest steps? failed after 3 attempts\.$/m,
    temporary: true,
  },
  // The operating system refused a new process after the Git helpers
  // retried the start (CTX-952): too many processes, or too little memory.
  {
    code: "server_busy",
    step: null,
    match:
      /spawn \S+ (?:eagain|enomem|emfile|enfile)\b|the server could not start a process: it runs too many processes, or it has too little memory/,
    text: "The server could not start a process: it runs too many processes, or it has too little memory.",
    temporary: true,
  },
  {
    code: "too_many_sources",
    step: "plan",
    match: /one re-ingestion run handles at most/,
  },
  {
    code: "source_access",
    step: "read_source",
    match:
      /cannot read the default branch|repository not found|authentication failed|could not read username|permission to .* denied/,
    text: "ctxpipe cannot read the default branch of a repository.",
  },
  {
    code: "workspace_write_access",
    step: "publish",
    match:
      /not writable|write access|contents write|resource not accessible by integration|requires a connected github repository|no_writable_destination/,
    text: "ctxpipe has no write access to the Workspace repository.",
  },
  {
    code: "sandbox",
    step: "ingest",
    match: /sandbox/,
    text: "The sandbox of the run failed.",
    temporary: true,
  },
  {
    code: "publish_conflict",
    step: "publish",
    match: /semantic merge|default branch kept changing|binding changed/,
    text: "The default branch kept changing, or ctxpipe could not merge its changes.",
    temporary: true,
  },
  {
    code: "model",
    step: "ingest",
    match: /\bmodel\b|provider|rate limit|structured output|overloaded|\b429\b/,
    text: "The model provider returned an error.",
    temporary: true,
  },
  {
    // A Git output that is larger than ctxpipe keeps in memory (CTX-933).
    code: "repository_too_large",
    step: null,
    match: /too large for ctxpipe to read|maxbuffer length exceeded/,
    text: "The repository is too large for ctxpipe to read in one step.",
  },
  {
    code: "timeout",
    step: "wait",
    match: /waited too long for its turn/,
  },
  // A Git command on a large repository (CTX-933).
  {
    code: "timeout",
    step: null,
    match: /^git [a-z-]+ did not finish in the time/m,
    text: "Git commands did not finish in the time that ctxpipe waits.",
  },
  {
    code: "timeout",
    step: "ingest",
    match: /did not finish in the time/,
    text: "A step did not finish in the time that ctxpipe waits.",
  },
]

/**
 * One short line of `text`: its first line, with no stack frame, no
 * credential in a URL, and no token, at most 240 characters.
 */
export function safeFailureSummary(text: string): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("at ")) ?? ""
  const clean = line
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "[token]")
    .replace(/\b(token|key|secret|password)=\S+/gi, "$1=[hidden]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [hidden]")
  return clean.length > 240 ? `${clean.slice(0, 239)}…` : clean
}

/**
 * The text of ctxpipe for an error text that can be of another program. The
 * text about a repository that refuses the access stays: it has the fix.
 */
export function knownFailureText(text: string): string {
  if (Object.values<string>(GIT_REMOTE_ACCESS_MESSAGES).includes(text))
    return text
  const lower = text.toLowerCase()
  return (
    RULES.find((r) => r.match.test(lower))?.text ??
    "ctxpipe does not know the cause. The log of ctxpipe has the error."
  )
}

/** An error, or the error that a workflow run keeps: it has the name of the first error. */
type FailureError = { name?: string; message?: string; cause?: unknown }

/**
 * The reason that a failed row keeps. The text of a `PublicError` stays, also
 * when a workflow step failed with it: the step gives a new error with the
 * same message and the first error as its cause. Any other error keeps its
 * class, with the text of that class.
 */
export function recordedFailureReason(thrown: unknown): string {
  const error = (
    thrown !== null && typeof thrown === "object"
      ? thrown
      : { message: String(thrown ?? "") }
  ) as FailureError
  const message = error.message ?? ""
  return [error.name, (error.cause as FailureError | undefined)?.name].includes(
    "PublicError",
  )
    ? message
    : knownFailureText(message)
}

/**
 * The failed repository, the cause text, and the rule that matches it. When
 * a repository ran and did not finish, only its report lines classify the
 * failure: the row text names the repository, and a name such as
 * `acme/model-sandbox-provider` must not match a rule. The row text
 * classifies a failure that no repository caused.
 */
function matchFailure(input: FailureInput) {
  const repositories = input.repositories ?? []
  const failed = repositories.find(
    (r) => r.status !== "done" && r.status !== "pending" && r.report.length,
  )
  const ran = repositories.some(
    (r) => r.status !== "done" && r.status !== "pending",
  )
  const cause = failed?.report.join("\n") ?? input.failureReason ?? ""
  const text = (ran ? (failed?.report.join("\n") ?? "") : cause).toLowerCase()
  return { failed, cause, rule: RULES.find((r) => r.match.test(text)) }
}

/** True when a second run of the failed upgrade can pass with no change by the user (CTX-896). */
export function isTemporaryFailure(input: FailureInput): boolean {
  return matchFailure(input).rule?.temporary === true
}

/** The class of a failed upgrade row. Null when the row did not fail. */
export function classifyUpgradeFailure(
  input: FailureInput,
): UpgradeFailure | null {
  if (input.status !== "failed") return null
  const { failed, cause, rule } = matchFailure(input)
  return {
    code: rule?.code ?? "unknown",
    step: rule?.step ?? (failed ? "ingest" : null),
    repository: failed?.repository ?? null,
    // The card gives the fix, so the summary does not repeat it.
    summary:
      safeFailureSummary(cause).replace(/\s*Start it again\.$/, "") ||
      "ctxpipe recorded no reason.",
  }
}
