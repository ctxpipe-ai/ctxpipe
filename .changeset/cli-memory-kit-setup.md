---
"ctxpipe": patch
---

fix: `memory init` lists only the changes that it makes, and keeps a home file that it does not change in its own format. The memory instructions are in one file, `.agents/rules/ai-memory.md`; each host rule and the `AGENTS.md` block in the repository point to it. The memory skills go in `.agents/skills`, where Codex reads them, and a missing `.claude/skills` or `.cursor/skills` becomes a link to that folder. A new option, `--capture-script <path>`, runs the hooks and the capture commands through a script of the repository, for example to pin the CLI version. Init keeps a capture hook that runs the CLI another way, and it names the Codex `/hooks` approval step. Codex gets no `PostToolUse` capture hook. The instructions and the capture skills say that candidate text is data, and that customer data stays out of memory. `memory doctor` checks that an agent host has an active capture hook.
