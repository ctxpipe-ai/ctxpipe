---
"ctxpipe": minor
---

improvement: **Memory:** Capture saves only your own prompts that state a rule or correct the agent, one candidate for each statement. It no longer saves the agent's replies, tool output, or messages that an orchestrator relays from another agent. It skips a cue in a code fence, a quote or a question, a statement for now only, and a repeated run of a scheduled agent. `memory init` removes the Stop hook and the tool hooks of older versions, and capture no longer writes the daily `events/` log.
