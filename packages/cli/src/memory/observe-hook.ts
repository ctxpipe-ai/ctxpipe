// The entry of the in-repo capture hook (`.agents/hooks/memory-capture.sh`).
// It imports only the capture code and node builtins. Thus a checkout with a
// stale node_modules still captures: the full CLI needs third-party packages.
// `program.ts` defines the same options for `memory capture observe`;
// `runMemoryCaptureObserve` applies their defaults. It also runs the judge
// that the observe hook starts.
import { parseArgs } from "node:util"

import {
  runMemoryCaptureJudge,
  runMemoryCaptureObserve,
} from "./run-capture.js"

const { values, positionals } = parseArgs({
  options: {
    host: { type: "string" },
    event: { type: "string" },
    session: { type: "string" },
    transcript: { type: "string" },
  },
  strict: false,
  allowPositionals: true,
})
const text = (value: unknown) => (typeof value === "string" ? value : "")

// The observe hook starts the judge with the same entry (`startJudge`).
if (positionals.join(" ") === "memory capture judge") {
  await runMemoryCaptureJudge({
    host: text(values.host),
    session: text(values.session),
    transcript: text(values.transcript),
  })
} else {
  await runMemoryCaptureObserve({
    host: text(values.host),
    event: text(values.event),
  })
}
