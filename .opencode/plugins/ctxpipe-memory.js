// ctxpipe local memory capture. Managed by `ctxpipe memory init`; edits are overwritten.
import { spawn } from "node:child_process"

const observe = (root, cwd, prompt, sessionID) => {
  if (!prompt.trim()) return
  try {
    // The shell of the platform: also cmd.exe on Windows.
    const child = spawn(
      "bash .agents/hooks/memory-capture.sh memory capture observe --host opencode --event UserPromptSubmit",
      { shell: true, windowsHide: true, cwd: root, detached: true, stdio: ["pipe", "ignore", "ignore"] },
    )
    child.on("error", () => {})
    child.stdin.on("error", () => {})
    child.stdin.end(JSON.stringify({ cwd, prompt, session_id: sessionID }))
    child.unref()
  } catch {
    // fail-open: never break the session
  }
}

export default {
  id: "ctxpipe-memory",
  // OpenCode 2.x
  async setup(ctx) {
    const cwd = ctx.location.directory
    const root = ctx.location.project?.directory || cwd
    await ctx.session.hook("prompt", (event) => {
      observe(root, cwd, event.prompt?.text ?? "", event.sessionID)
    })
  },
  // OpenCode 1.x
  async server({ directory, worktree }) {
    const cwd = directory
    const root = worktree || directory
    return {
      "chat.message": async (message, output) => {
        const prompt = output.parts
          .filter((part) => part.type === "text" && typeof part.text === "string")
          .map((part) => part.text)
          .join("\n")
        observe(root, cwd, prompt, message.sessionID)
      },
    }
  },
}
