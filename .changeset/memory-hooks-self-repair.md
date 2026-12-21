---
"ctxpipe": minor
---

fix: **Memory:** A re-run of `memory init` moves a setup from a CLI version between 0.2.0 and 0.5.1 to the current layout, with the old lesson and decision records. A setup of CLI 0.2.0 repairs its hooks at the next agent session, so capture runs again. `memory doctor` reports an old setup and names the command that upgrades it.
