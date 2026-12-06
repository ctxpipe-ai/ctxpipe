/**
 * The entry of an index run for `runner.test.ts`: the entry of `main.ts`,
 * with the config schema that also accepts plain HTTP on a loopback address,
 * so that the test serves the bucket and the OTLP intake on loopback. The
 * test starts it with Bun as a non-root uid, as the task definition does.
 */
import { runIndexSandboxEntry } from "../domain/indexSandbox/main.js"

process.exit(
  await runIndexSandboxEntry(async () =>
    (
      await import("../domain/indexSandbox/contract.js")
    ).indexRunConfigSchemaWith({ loopbackHttpForTests: true }),
  ),
)
