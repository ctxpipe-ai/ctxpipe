import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it, vi } from "vitest"

import {
  allowedQuestions,
  exitCodeOf,
  printResult,
  requireFlags,
  UsageError,
  type CheckResult,
} from "../../src/aws/result.js"

function check(status: CheckResult["status"]): CheckResult {
  return { id: `x.${status}`, status, detail: status }
}

const resultModule = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../dist/aws/result.js",
)

// Runs a command body with runAwsCommand of the built CLI in a new process,
// so that the test reads the real stdout, stderr and exit code.
function runCommand(body: string) {
  const script = `
    const { requireFlags, runAwsCommand } = await import(${JSON.stringify(resultModule)})
    await runAwsCommand("init", { json: true }, async (progress) => { ${body} })
  `
  const run = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      encoding: "utf8",
    },
  )
  return { stdout: run.stdout, stderr: run.stderr, status: run.status }
}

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
  it("prints one JSON object on stdout and progress on stderr", () => {
    const run = runCommand(`
      progress("working")
      return {
        checks: [
          { id: "x.pass", status: "pass", detail: "pass" },
          { id: "x.needs_person", status: "needs_person", detail: "needs_person" },
        ],
        dir: "/x",
      }
    `)
    expect(run.stderr).toBe("working\n")
    expect(run.stdout.trim().split("\n")).toHaveLength(1)
    expect(JSON.parse(run.stdout)).toEqual({
      command: "init",
      exitCode: 2,
      checks: [check("pass"), check("needs_person")],
      dir: "/x",
    })
    expect(run.status).toBe(2)
  })

  it("gives exit code 3 and the asks for a usage error", () => {
    const run = runCommand(`requireFlags({ "--domain": undefined })`)
    const result = JSON.parse(run.stdout)
    expect(result.exitCode).toBe(3)
    expect(result.missing[0].flag).toBe("--domain")
    expect(result.missing[0].ask).toMatch(/domain name/)
    expect(run.status).toBe(3)
  })

  it("gives exit code 1 and the message for an unexpected error", () => {
    const run = runCommand(`throw new Error("boom")`)
    expect(JSON.parse(run.stdout)).toEqual({
      command: "init",
      exitCode: 1,
      checks: [],
      error: "boom",
    })
    expect(run.status).toBe(1)
  })
})

describe("printResult", () => {
  it("prints the next steps, in order, before the exit line of the text summary", () => {
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true)
    printResult(
      {
        command: "verify",
        exitCode: 0,
        checks: [check("pass")],
        nextSteps: ["Open the origin.", "Connect GitHub."],
      },
      false,
    )
    const text = String(write.mock.calls[0]?.[0])
    write.mockRestore()
    expect(text).toBe(
      [
        "ok   x.pass: pass",
        "Next steps:",
        "  1. Open the origin.",
        "  2. Connect GitHub.",
        "ctxpipe aws verify: exit 0",
        "",
      ].join("\n"),
    )
  })
})
