---
"ctxpipe": minor
---

improvement: Memory capture saves only your own prompts that state a rule or correct the agent ("we don't want…", "you should have…", "from now on…"). Each statement makes one candidate that holds only the rule sentence. It no longer saves the agent's replies, tool output, or messages that an orchestrator sends as a prompt. `memory init` removes the Stop hook and the tool hooks of older versions, and the review hides the candidates that they wrote. Capture no longer writes the daily `events/YYYY-MM-DD.jsonl` log; `candidates.jsonl` holds each candidate. In a replay of five weeks of real prompts, 60% of the saved candidates were rules (before: under 1%), and 80% of the rules were saved (before: 5%).
