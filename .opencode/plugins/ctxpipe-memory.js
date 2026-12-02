// ctxpipe local memory capture. Managed by `ctxpipe memory init`; edits are overwritten.
export const CtxpipeMemory = async ({ $, directory, worktree }) => {
  const observe = (payload) => {
    const input = new Response(JSON.stringify({ cwd: directory, ...payload }))
    return $`bash .agents/hooks/memory-capture.sh memory capture observe --host opencode --event UserPromptSubmit < ${input}`
      .cwd(worktree || directory)
      .quiet()
      .nothrow()
      .text()
  }

  return {
    "chat.message": async (input, output) => {
      const prompt = output.parts
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
      if (!prompt.trim()) return
      observe({ prompt, session_id: input.sessionID }).catch(() => {})
    },
  }
}
