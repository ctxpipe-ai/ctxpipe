---
"ctxpipe": patch
---

fix: With `memory init --capture-script`, the memory rule, the OpenCode plugin and the advice of `memory doctor` name the capture script, not `npx -y ctxpipe`, so an agent runs the CLI version that the script pins.
