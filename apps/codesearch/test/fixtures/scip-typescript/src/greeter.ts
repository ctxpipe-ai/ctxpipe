export interface Named {
  name: string
}

export class Greeter implements Named {
  constructor(public name: string) {}

  greet(other: Named): string {
    return `Hello ${other.name}, I am ${this.name}`
  }
}
