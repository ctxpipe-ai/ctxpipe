---
"ctxpipe": minor
---

improvement: **Memory:** Only your own prompts that state a rule or correct the agent become candidates, one candidate for each statement. Agent replies, tool output, and messages that an orchestrator relays from another agent do not become candidates. Capture skips a cue in a code fence, a quote or a question, a statement for now only, and a repeated run of a scheduled agent. `memory init` removes the tool hooks and the old Stop follow-up of older versions, and capture no longer writes the daily `events/` log.
