import { Greeter, type Named } from "./greeter.js"

const guest: Named = { name: "guest" }

export function main(): string {
  return new Greeter("host").greet(guest)
}
