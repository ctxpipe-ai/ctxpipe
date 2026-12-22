/**
 * The capabilities of the root session agent in the agent task (factory
 * `sandbox-tasks.ts`, `AGENT_SESSION_CAPABILITIES`): the task drops all
 * others.
 */
const AGENT_TASK_CAPABILITIES = [
  "CHOWN",
  "DAC_OVERRIDE",
  "KILL",
  "SETGID",
  "SETUID",
]

/** The `docker run` flags that give a container those capabilities only. */
export const AGENT_TASK_CAPABILITY_ARGS = [
  "--cap-drop",
  "ALL",
  ...AGENT_TASK_CAPABILITIES.flatMap((name) => ["--cap-add", name]),
]
