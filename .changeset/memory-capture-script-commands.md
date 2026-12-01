---
"ctxpipe": patch
---

fix: With `memory init --capture-script`, the memory rule, the OpenCode plugin and the `memory doctor` advice name the capture script, not `npx -y ctxpipe`. Thus an agent runs the CLI version that the script pins.
