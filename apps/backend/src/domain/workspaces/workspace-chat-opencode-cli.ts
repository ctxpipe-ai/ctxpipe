// The OpenCode version that the chat installs. The prerequisite checks
// (scripts/ci/prerequisites.mjs, scripts/checks/prerequisites.mjs) read this
// line, so this file is an input of each native backend lane
// (scripts/checks/lanes.mjs): a change to it runs the whole lane. Put no
// other code in this file. Then a change to the chat code selects only the
// tests that run that code.
export const WORKSPACE_CHAT_OPENCODE_CLI = "opencode-ai@1.19.5" as const
