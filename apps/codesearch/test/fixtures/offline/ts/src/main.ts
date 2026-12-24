import { capitalize } from "lodash"

/** A greeting. */
export function greet(name: string): string {
  return capitalize(`hi ${name}`)
}
