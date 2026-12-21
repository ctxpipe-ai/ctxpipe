---
"ctxpipe": patch
---

improvement: **Memory:** `memory init` keeps the memory instructions in one file, `.agents/rules/ai-memory.md`, with a plain `## Local memory (ctxpipe)` section in each instruction file and no comment markers. It lists only the changes that it makes, and it does not write over a JSON settings file that is not valid JSON. The new option `--capture-script <path>` runs the hooks and the capture commands through a script of the repository, for example to pin the CLI version.
