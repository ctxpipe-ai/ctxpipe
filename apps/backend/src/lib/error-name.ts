/** An error, or the error that a workflow run keeps: its name and its message. */
type NamedError = { name?: string; message?: string; cause?: unknown }

/** `thrown` as an error. Any other value gives an error with its text. */
export function namedError(thrown: unknown): NamedError {
  return thrown !== null && typeof thrown === "object"
    ? thrown
    : { message: String(thrown ?? "") }
}

/**
 * True when `error` or its cause has the name `name`. A workflow step gives a
 * new error with the same message and the first error as its cause, and a
 * workflow run keeps the name of the first error, but not its class.
 */
export function hasErrorName(error: NamedError, name: string): boolean {
  return [error.name, namedError(error.cause).name].includes(name)
}
