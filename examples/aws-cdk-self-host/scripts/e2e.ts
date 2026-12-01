#!/usr/bin/env npx tsx
/**
 * The manual e2e run: deploy the stack, run the smoke, then run the full
 * teardown. Each step gets the same `-c key=value` arguments. The teardown
 * runs also when the deploy or the smoke fails, so a failed run leaves no
 * cost. `--keep` keeps the stack for debugging.
 *
 * Usage:
 *   pnpm --filter @ctxpipe/aws-cdk-self-host e2e -- -c domainName=app.example.com -c hostedZoneId=Z0123456789ABCDEF -c hostedZoneName=example.com
 *   pnpm --filter @ctxpipe/aws-cdk-self-host e2e:keep -- -c ...
 */
import { spawnSync } from "node:child_process"
import { join } from "node:path"

const args = process.argv.slice(2).filter((arg) => arg !== "--")
const keep = args.includes("--keep")
const context = args.filter((arg) => arg !== "--keep")
const packageRoot = join(__dirname, "..")

const step = (name: string, command: string, commandArgs: string[]): boolean => {
  console.log(`\n== ${name}`)
  const result = spawnSync(command, commandArgs, {
    cwd: packageRoot,
    stdio: "inherit",
  })
  if (result.status !== 0) console.error(`${name} failed (exit ${result.status}).`)
  return result.status === 0
}

const passed =
  step("deploy", "pnpm", ["run", "cdk", "deploy", "--require-approval", "never", ...context]) &&
  step("smoke", "pnpm", ["exec", "tsx", "scripts/smoke.ts", ...context])

const tornDown = keep
  ? (console.log("\nKeeping the stack (--keep). Run `pnpm teardown` with the same -c values later."), true)
  : step("teardown", "pnpm", ["exec", "tsx", "scripts/teardown.ts", ...context])

process.exitCode = passed && tornDown ? 0 : 1
