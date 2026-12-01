// The result contract of the `ctxpipe aws` commands (ADR-076 decision 2).
// Each command takes flags only and never prompts. With `--json`, it prints
// one JSON object on stdout at the end. Progress always goes to stderr.

import questionsFile from "./questions.json" with { type: "json" }

export type CheckStatus = "pass" | "fail" | "needs_person" | "warn" | "skip"

export interface CheckFix {
  /**
   * The command of the fix. Rule, for each status (`warn` too): the user
   * runs, in a terminal of their own, each command that can ask for a key
   * or a sign-in (`aws configure`, `aws sso login`) and each command of a
   * `needs_person` fix. The agent can run only the other commands.
   */
  command?: string
  url?: string
  /** The text that the agent can give to the user. */
  say?: string
  /** The expected wait, for example "about 24 hours". */
  wait?: string
  /** True when `aws deploy` does the fix itself after the approval. */
  byDeploy?: boolean
}

export interface CheckResult {
  id: string
  status: CheckStatus
  detail: string
  fix?: CheckFix
}

/** 0: each check is pass, warn or skip. 1: a check is fail. 2: a check is needs_person and none is fail. 3: a usage error. */
type ExitCode = 0 | 1 | 2 | 3

interface MissingFlag {
  flag: string
  /** The allowed question for the flag, from questions.json. */
  ask: string
}

/** The checks of a command. A command adds its own fields to it, for example the folder of the app. */
export interface CommandOutput {
  checks: CheckResult[]
  /** The steps for the person after the command, in order. */
  nextSteps?: string[]
}

/** The one JSON object that a command prints with `--json`. */
type AwsCommandResult<T extends CommandOutput = CommandOutput> = T & {
  command: string
  exitCode: ExitCode
  /** The usage error or the unexpected error, when there is one. */
  error?: string
  /** The required flags that are missing (exit code 3). */
  missing?: MissingFlag[]
}

interface AllowedQuestion {
  id: string
  flag: string | null
  question: string
  when: string
  default: string | null
}

export const allowedQuestions: AllowedQuestion[] = questionsFile.questions

/** A usage error gives exit code 3. Give `missing` for each required flag that is not there. */
export class UsageError extends Error {
  readonly missing: MissingFlag[]

  constructor(message: string, missing: MissingFlag[] = []) {
    super(message)
    this.name = "UsageError"
    this.missing = missing
  }
}

/** Throws a UsageError with the allowed question of each flag that has no value. */
export function requireFlags(values: Record<string, string | undefined>): void {
  const missing = Object.entries(values)
    .filter(([, value]) => value === undefined || value.trim() === "")
    .map(([flag]) => {
      const entry = allowedQuestions.find((q) => q.flag === flag)
      if (!entry) throw new Error(`questions.json has no question for ${flag}`)
      return { flag, ask: entry.question }
    })
  if (missing.length > 0) {
    throw new UsageError(
      `Missing required flags: ${missing.map((m) => m.flag).join(", ")}`,
      missing,
    )
  }
}

export function exitCodeOf(checks: CheckResult[]): ExitCode {
  if (checks.some((c) => c.status === "fail")) return 1
  if (checks.some((c) => c.status === "needs_person")) return 2
  return 0
}

export type Progress = (message: string) => void

/**
 * Runs the body of an `aws` command and prints its result. It sets
 * `process.exitCode` and does not throw. Each `aws` command uses it.
 */
export async function runAwsCommand<T extends CommandOutput>(
  command: string,
  options: { json: boolean },
  body: (progress: Progress) => Promise<T>,
): Promise<void> {
  const progress: Progress = (message) => {
    process.stderr.write(`${message}\n`)
  }
  let result: AwsCommandResult<T> | AwsCommandResult
  try {
    const output = await body(progress)
    result = { command, exitCode: exitCodeOf(output.checks), ...output }
  } catch (err) {
    result = errorResult(command, err)
  }
  printResult(result, options.json)
  process.exitCode = result.exitCode
}

/** The result of a command that stopped on an error before its checks ended. */
export function errorResult(command: string, err: unknown): AwsCommandResult {
  if (err instanceof UsageError) {
    return {
      command,
      exitCode: 3,
      checks: [],
      error: err.message,
      ...(err.missing.length > 0 ? { missing: err.missing } : {}),
    }
  }
  return {
    command,
    exitCode: 1,
    checks: [],
    error: err instanceof Error ? err.message : String(err),
  }
}

export function printResult(result: AwsCommandResult, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }
  const statusMark: Record<CheckStatus, string> = {
    pass: "ok  ",
    fail: "FAIL",
    needs_person: "USER",
    warn: "warn",
    skip: "skip",
  }
  const lines: string[] = []
  for (const check of result.checks) {
    lines.push(`${statusMark[check.status]} ${check.id}: ${check.detail}`)
    if (check.fix?.say) lines.push(`     ${check.fix.say}`)
    if (check.fix?.command) lines.push(`     run: ${check.fix.command}`)
    if (check.fix?.url) lines.push(`     see: ${check.fix.url}`)
    if (check.fix?.wait) lines.push(`     wait: ${check.fix.wait}`)
  }
  if (result.nextSteps?.length) {
    lines.push("Next steps:")
    result.nextSteps.forEach((step, index) => {
      lines.push(`  ${index + 1}. ${step}`)
    })
  }
  if (result.error) lines.push(`error: ${result.error}`)
  for (const m of result.missing ?? []) {
    lines.push(`missing ${m.flag}: ask the user "${m.ask}"`)
  }
  lines.push(`ctxpipe aws ${result.command}: exit ${result.exitCode}`)
  process.stdout.write(`${lines.join("\n")}\n`)
}
