// Runs a program of an `aws` command, for example npm or the CDK CLI.

import { spawn } from "node:child_process"

// Runs a program in the app folder. Its output goes to stderr (progress);
// the last lines come back for the check detail.
export function runProcess(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; tail: string }> {
  return new Promise((done) => {
    const lines: string[] = []
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    })
    const keep = (chunk: Buffer) => {
      process.stderr.write(chunk)
      lines.push(...chunk.toString("utf8").split("\n").filter(Boolean))
      lines.splice(0, Math.max(0, lines.length - 30))
    }
    child.stdout.on("data", keep)
    child.stderr.on("data", keep)
    child.on("error", (err) => done({ code: 127, tail: err.message }))
    child.on("close", (code) =>
      done({ code: code ?? 1, tail: lines.join("\n") }),
    )
  })
}
