---
"ctxpipe": patch
---

improvement: A re-run of `memory init` turns a memory setup of CLI 0.2.0 to 0.5.1 into the current layout. It removes a config file that holds only the old memory MCP, links a skills folder that holds only the memory skills, and refreshes the `.gitignore` block and the seed files that nobody changed. `memory doctor` reports a setup that is older than the CLI and names the command that upgrades it.
