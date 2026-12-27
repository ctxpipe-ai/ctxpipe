import type { SandboxHandle } from "@tanstack/ai-sandbox"
import { expect } from "vitest"

import {
  INGEST_AGENT_USER,
  prepareIngestSandbox,
  resetIngestAgentFolders,
} from "../domain/ingestion/ingest-prepare.js"
import { type RootExec, runAsRoot } from "../domain/ingestion/ingest-root.js"
import {
  INGEST_OUT_ROOT,
  readIngestSkillBundle,
} from "../domain/ingestion/skill-bundle.js"

/** Processes that a stop must end. Each adds a byte to its file while it runs. */
const BUSY_PROCESSES = [
  // Its pid changes all the time.
  `perl -e 'use POSIX; $SIG{CHLD}="IGNORE"; POSIX::setsid(); while(1){ my $p=fork; POSIX::_exit(0) if $p; if(++$n%50==0){ open F,">>$ARGV[0]"; print F "x"; close F } }'`,
  // It ends each other process that its user may signal.
  `perl -e 'use POSIX; POSIX::setsid(); while(1){ for my $d (glob "/proc/[0-9]*"){ my ($p)=$d=~/(\\d+)/; next if $p==$$; kill 9,$p } open F,">>$ARGV[0]"; print F "x"; close F }'`,
]

/** Starts each busy process as `user`, calls `stop`, and checks that none is left. */
export async function expectStopEndsBusyProcesses(
  root: RootExec,
  user: string,
  stop: () => Promise<void>,
) {
  const marks = `/tmp/marks-${user}`
  const size = async () =>
    Number((await root(`stat -c %s ${marks} 2>/dev/null || echo 0`)).stdout)
  for (const process of BUSY_PROCESSES)
    for (let round = 0; round < 2; round += 1) {
      const before = await size()
      await runAsRoot(
        root,
        `setpriv --reuid=${user} --regid=${user} --clear-groups ${process} ${marks} </dev/null >/dev/null 2>&1 &`,
      )
      await expect.poll(size, { timeout: 15_000 }).toBeGreaterThan(before)
      await stop()
      const after = await size()
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(await size()).toBe(after)
      expect((await root(`pgrep -u ${user} -r R,S,D,T || true`)).stdout).toBe(
        "",
      )
    }
}

/**
 * The reset of an ingest step in a prepared sandbox of one runtime: it ends
 * each process of the agent user, and it gives that user empty folders.
 */
export async function expectIngestStepReset(
  handle: SandboxHandle,
  root: RootExec,
) {
  await prepareIngestSandbox(handle, root, {
    bundle: await readIngestSkillBundle(),
    opencodeConfig: {},
  })
  await runAsRoot(
    root,
    `runuser -u ${INGEST_AGENT_USER} -- touch ${INGEST_OUT_ROOT}/left`,
  )
  await expectStopEndsBusyProcesses(root, INGEST_AGENT_USER, () =>
    resetIngestAgentFolders(root),
  )
  expect((await root(`ls -A ${INGEST_OUT_ROOT}`)).stdout).toBe("files\n")
}
