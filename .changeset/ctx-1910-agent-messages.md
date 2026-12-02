---
"ctxpipe": patch
---

improvement: Memory capture no longer saves a message that an orchestrator sends from another agent, when the orchestrator closes the message with a tag such as Paseo's `<paseo-message … />`. Before, capture skipped only a message that starts with a tag, so a lead's orders to its builders filled the candidates of the repository.
