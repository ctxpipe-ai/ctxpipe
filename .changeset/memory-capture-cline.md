---
"ctxpipe": minor
---

improvement: `memory init --agents cline` installs memory capture for Cline. It writes hook programs to `.clinerules/hooks/`: `UserPromptSubmit` for capture, and `TaskStart` and `TaskResume` for the count line. The memory rule goes to `.clinerules/`. Init keeps a Cline hook that the person wrote, and it names the command to add to it. It also says that Cline runs the hooks only with Enable Hooks on, in a trusted workspace. `init` prints the steps to add the ctxpipe MCP server in Cline. Cline has no judge: it uses the cues. The wizard and `ctxpipe doctor` also find Cline and GitHub Copilot Chat by their editor extension, with no command on the `PATH`.
