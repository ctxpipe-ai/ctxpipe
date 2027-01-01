import { EvlogError } from "evlog"
import { HTTPException } from "hono/http-exception"

import { GitRemoteAccessError } from "../services/git/clone-tree.js"

type CallerError = {
  message: string
  why?: string
  fix?: string
  link?: string
  status: number
}

/**
 * The answer of an error that our code made for the caller, or undefined for
 * each other error. Only such an error keeps its text and its status: the
 * text of any other error (a driver, a library, another service) is for the
 * log. An error for the caller is a `createError` with a status below 500, a
 * request that Hono refuses, or a repository that ctxpipe cannot read.
 */
export function callerError(error: unknown): CallerError | undefined {
  if (error instanceof EvlogError && error.status < 500)
    return {
      message: error.message,
      why: error.why,
      fix: error.fix,
      link: error.link,
      status: error.status,
    }
  if (error instanceof HTTPException && error.status < 500)
    return { message: error.message, status: error.status }
  if (error instanceof GitRemoteAccessError)
    return { message: error.message, status: error.status ?? 403 }
  return undefined
}
