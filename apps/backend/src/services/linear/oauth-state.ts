import { connectorOAuthState } from "../connectors/oauth/state.js"

const linearState = connectorOAuthState("linear")

export function createLinearOAuthState(
  input: Parameters<typeof linearState.create>[0],
): string {
  return linearState.create(input).state
}

export const verifyLinearOAuthState = linearState.verify
