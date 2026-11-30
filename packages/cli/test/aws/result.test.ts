import { afterEach, describe, expect, it, vi } from "vitest"

import {
  allowedQuestions,
  exitCodeOf,
  requireFlags,
  runAwsCommand,
  UsageError,
  type CheckResult,
} from "../../src/aws/result.js"

function check(status: CheckResult["status"]): CheckResult {
  return { id: `x.${status}`, status, detail: status }
}

function captureStreams() {
  const out: string[] = []
  const err: string[] = []
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out.push(String(chunk))
    return true
  })
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    err.push(String(chunk))
    return true
  })
  return { out, err }
}

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
})

describe("exit codes", () => {
  it("is 0 for pass, warn and skip", () => {
    expect(exitCodeOf([check("pass"), check("warn"), check("skip")])).toBe(0)
  })

  it("is 1 when a check fails, also with needs_person", () => {
    expect(exitCodeOf([check("needs_person"), check("fail")])).toBe(1)
  })

  it("is 2 when a check needs a person and none fails", () => {
    expect(exitCodeOf([check("pass"), check("needs_person")])).toBe(2)
  })
})

describe("requireFlags", () => {
  it("gives the allowed question of each missing flag from questions.json", () => {
    let error: unknown
    try {
      requireFlags({ "--domain": undefined, "--admin-email": " " })
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(UsageError)
    const domain = allowedQuestions.find((q) => q.flag === "--domain")
    expect((error as UsageError).missing).toEqual([
      { flag: "--domain", ask: domain?.question },
      {
        flag: "--admin-email",
        ask: allowedQuestions.find((q) => q.flag === "--admin-email")?.question,
      },
    ])
  })

  it("does nothing when each flag has a value", () => {
    expect(() =>
      requireFlags({ "--domain": "ctxpipe.example.com" }),
    ).not.toThrow()
  })
})

describe("runAwsCommand", () => {
  it("prints one JSON object on stdout and progress on stderr", async () => {
    const { out, err } = captureStreams()
    await runAwsCommand("init", { json: true }, async (progress) => {
      progress("working")
      return { checks: [check("pass"), check("needs_person")], dir: "/x" }
    })
    expect(err.join("")).toBe("working\n")
    expect(out).toHaveLength(1)
    expect(JSON.parse(out[0] ?? "")).toEqual({
      command: "init",
      exitCode: 2,
      checks: [check("pass"), check("needs_person")],
      dir: "/x",
    })
    expect(process.exitCode).toBe(2)
  })

  it("gives exit code 3 and the asks for a usage error", async () => {
    const { out } = captureStreams()
    await runAwsCommand("init", { json: true }, async () => {
      requireFlags({ "--domain": undefined })
      return { checks: [] }
    })
    const result = JSON.parse(out[0] ?? "")
    expect(result.exitCode).toBe(3)
    expect(result.missing[0].flag).toBe("--domain")
    expect(result.missing[0].ask).toMatch(/domain name/)
    expect(process.exitCode).toBe(3)
  })

  it("gives exit code 1 and the message for an unexpected error", async () => {
    const { out } = captureStreams()
    await runAwsCommand("init", { json: true }, async () => {
      throw new Error("boom")
    })
    expect(JSON.parse(out[0] ?? "")).toEqual({
      command: "init",
      exitCode: 1,
      checks: [],
      error: "boom",
    })
  })
})
