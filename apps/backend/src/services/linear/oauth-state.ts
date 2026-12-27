import { connectorOAuthState } from "../connectors/oauth/state.js"

const linearState = connectorOAuthState("linear")

export function createLinearOAuthState(
  input: Parameters<typeof linearState.create>[0],
): string {
  return linearState.create(input).state
}

export function verifyLinearOAuthState(
  input: Parameters<typeof linearState.verify>[0] & { orgId?: string },
) {
  const state = linearState.verify(input)
  return input.orgId && state?.orgId !== input.orgId ? undefined : state
}
