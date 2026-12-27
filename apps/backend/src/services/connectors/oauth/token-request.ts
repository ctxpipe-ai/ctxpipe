/**
 * The longest time of a token request to a provider. A client can use a
 * shorter one. `refreshConnectionTokens` waits for a refresh of another worker
 * on this basis, so a request with no such limit can outlive that wait.
 */
export const TOKEN_REQUEST_MAX_MS = 30_000
