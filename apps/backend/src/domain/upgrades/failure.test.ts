import { describe, expect, it } from "vitest"

import { PublicError } from "../../lib/public-error.js"
import { GIT_REMOTE_ACCESS_MESSAGES } from "../../services/git/clone-tree.js"
import {
  classifyUpgradeFailure,
  isTemporaryFailure,
  recordedFailureReason,
  safeFailureSummary,
} from "./failure.js"

const failed = (report: string[], repository = "acme/ky") => ({
  status: "failed",
  failureReason: `The re-ingestion did not finish for ${repository}. Start it again.`,
  repositories: [{ repository, status: "partial", report }],
})

describe("classifyUpgradeFailure", () => {
  it("names the publish step and the merge cause of the CTX-895 failure", () => {
    expect(
      classifyUpgradeFailure(
        failed([
          "The semantic merge failed: The model did not call the structured output tool",
        ]),
      ),
    ).toEqual({
      code: "publish_conflict",
      step: "publish",
      repository: "acme/ky",
      summary:
        "The semantic merge failed: The model did not call the structured output tool",
    })
  })

  it.each([
    [
      [
        "ctxpipe cannot read the default branch of the repository. Repository not found.",
      ],
      "source_access",
      "read_source",
    ],
    [["The Workspace is not writable"], "workspace_write_access", "publish"],
    [
      ["The ingestion run failed: The ingest sandbox did not start"],
      "sandbox",
      "ingest",
    ],
    [
      ["The ingestion run failed: The model provider returned 429"],
      "model",
      "ingest",
    ],
    [
      ["The ingestion run did not finish in the time that the upgrade waits."],
      "timeout",
      "ingest",
    ],
    [["The ingestion run failed: something odd"], "unknown", "ingest"],
    [
      [
        "2 ingest steps failed after 3 attempts. A step reached its time limit.",
      ],
      "timeout",
      "ingest",
    ],
    [
      ["1 ingest step failed after 3 attempts. The model returned an error."],
      "model",
      "ingest",
    ],
    [["1 ingest step failed after 3 attempts."], "unknown", "ingest"],
    [
      [
        "no_writable_destination",
        "The ingestion run did not publish to this Workspace: the Workspace was not a destination of the run.",
      ],
      "workspace_write_access",
      "publish",
    ],
  ])("classifies %j as %s at %s", (report, code, step) => {
    expect(classifyUpgradeFailure(failed(report))).toMatchObject({ code, step })
  })

  it.each([
    "stdout maxBuffer length exceeded",
    "The Git repository is too large for ctxpipe to read in one step: the Git pack of its commit is 300 MiB, and the limit is 190 MiB.",
  ])(
    "names a Git output that is too large as a known cause: %s",
    (failureReason) => {
      expect(
        classifyUpgradeFailure({ status: "failed", failureReason }),
      ).toMatchObject({ code: "repository_too_large", step: null })
    },
  )

  it.each(["spawn git EAGAIN", "spawn git ENOMEM", "spawn git EMFILE"])(
    "names a refused Git process start as a temporary known cause: %s",
    (failureReason) => {
      const failure = { status: "failed", failureReason }
      expect(classifyUpgradeFailure(failure)).toMatchObject({
        code: "server_busy",
        step: null,
        summary: failureReason,
      })
      expect(isTemporaryFailure(failure)).toBe(true)
    },
  )

  it("names a Git command that took too long as a timeout", () => {
    expect(
      classifyUpgradeFailure({
        status: "failed",
        failureReason:
          "Git fetch did not finish in the time that ctxpipe waits (600 s).",
      }),
    ).toMatchObject({ code: "timeout", step: null })
  })

  it("does not classify by a repository name", () => {
    const input = failed([], "acme/model-sandbox-provider")
    expect(isTemporaryFailure(input)).toBe(false)
    expect(classifyUpgradeFailure(input)).toMatchObject({
      code: "unknown",
      repository: null,
    })
  })

  it("retries steps that failed with no known cause", () => {
    expect(
      isTemporaryFailure(failed(["2 ingest steps failed after 3 attempts."])),
    ).toBe(true)
  })

  it("reads a row error with no repository", () => {
    expect(
      classifyUpgradeFailure({
        status: "failed",
        failureReason:
          "The Workspace has 30 source repositories. One re-ingestion run handles at most 20.",
      }),
    ).toMatchObject({ code: "too_many_sources", step: "plan" })
    expect(
      classifyUpgradeFailure({
        status: "failed",
        failureReason: "ctxpipe could not queue the upgrade. Start it again.",
      }),
    ).toMatchObject({
      code: "unknown",
      summary: "ctxpipe could not queue the upgrade.",
    })
    expect(
      classifyUpgradeFailure({ status: "failed", failureReason: null }),
    ).toEqual({
      code: "unknown",
      step: null,
      repository: null,
      summary: "ctxpipe recorded no reason.",
    })
  })

  it("gives no failure for a row that did not fail", () => {
    expect(
      classifyUpgradeFailure({ status: "completed", failureReason: null }),
    ).toBeNull()
  })
})

describe("safeFailureSummary", () => {
  it("keeps one line with no stack frame and no credential", () => {
    expect(
      safeFailureSummary(
        "fatal: https://x-access-token:ghs_abcdefghijklmnopqrstuv@github.com/a/b failed token=abc\n    at run (/app/x.js:1:2)",
      ),
    ).toBe("fatal: https://github.com/a/b failed token=[hidden]")
    expect(safeFailureSummary("x".repeat(300))).toHaveLength(240)
  })
})

describe("isTemporaryFailure", () => {
  it("retries a step time limit, but not a long wait for a turn or a run", () => {
    expect(
      isTemporaryFailure(
        failed([
          "1 ingest step failed after 3 attempts. A step reached its time limit.",
        ]),
      ),
    ).toBe(true)
    expect(
      isTemporaryFailure(
        failed([
          "The ingestion run did not finish in the time that the upgrade waits.",
        ]),
      ),
    ).toBe(false)
    expect(
      isTemporaryFailure({
        status: "failed",
        failureReason:
          "An ingestion run of a source repository of this Workspace has not ended. The re-ingestion starts after it. The re-ingestion waited too long for its turn. Start it again.",
      }),
    ).toBe(false)
  })
})

describe("recordedFailureReason", () => {
  it("keeps a text that our code wrote for the user", () => {
    const error = new PublicError("The Workspace is gone")
    expect(recordedFailureReason(error)).toBe("The Workspace is gone")
    // The error of a workflow step has the first error as its cause.
    expect(
      recordedFailureReason(new Error(error.message, { cause: error })),
    ).toBe("The Workspace is gone")
    // A workflow run keeps the name and the message of the first error.
    expect(
      recordedFailureReason({ name: "PublicError", message: error.message }),
    ).toBe("The Workspace is gone")
  })

  it("keeps the text about a repository that refuses the access", () => {
    expect(
      recordedFailureReason(new Error(GIT_REMOTE_ACCESS_MESSAGES.denied)),
    ).toBe(GIT_REMOTE_ACCESS_MESSAGES.denied)
  })

  // A raw error, and the class that it had before its text was replaced.
  it.each([
    ["spawn git EAGAIN", "server_busy", null],
    ["fatal: Authentication failed", "source_access", "read_source"],
    [
      "Resource not accessible by integration",
      "workspace_write_access",
      "publish",
    ],
    ["the sandbox exited", "sandbox", "ingest"],
    ["the semantic merge stopped", "publish_conflict", "publish"],
    ["429 from the provider", "model", "ingest"],
    ["stdout maxBuffer length exceeded", "repository_too_large", null],
    ["git fetch did not finish in the time", "timeout", null],
    ["the step did not finish in the time", "timeout", "ingest"],
    ["Failed query: select 1", "unknown", null],
    ["the editor could not start a process", "unknown", null],
  ])("keeps the class of %j, and not its text", (message, code, step) => {
    const before = { status: "failed", failureReason: message }
    const failureReason = recordedFailureReason(
      new Error(`${message} internal-detail`),
    )
    expect(failureReason).not.toContain("internal-detail")
    expect(classifyUpgradeFailure(before)).toMatchObject({ code, step })
    const after = { status: "failed", failureReason }
    expect(classifyUpgradeFailure(after)).toMatchObject({ code, step })
    expect(isTemporaryFailure(after)).toBe(isTemporaryFailure(before))
  })
})
