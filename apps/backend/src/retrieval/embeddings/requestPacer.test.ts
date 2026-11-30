import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { RequestPacer } from "./requestPacer.js"

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] })
})

afterEach(() => {
  vi.useRealTimers()
})

/** The round of the next turn, after the wait for it in fake time. */
async function turn(pacer: RequestPacer): Promise<number> {
  const round = pacer.turn()
  await vi.runAllTimersAsync()
  return round
}

/** The start times of `count` turns, in milliseconds of fake time. */
async function starts(pacer: RequestPacer, count: number): Promise<number[]> {
  const times: number[] = []
  for (let index = 0; index < count; index++) {
    await turn(pacer)
    times.push(performance.now())
  }
  return times
}

it("halves the rate one time for the throttles of one round, and the requests in flight do not halve it again", async () => {
  const pacer = new RequestPacer()
  // The first rate: 50 requests a second.
  const [first = 0, second = 0] = await starts(pacer, 2)
  expect(second - first).toBe(20)
  // Four requests in flight got their turns in round 0, and each is
  // throttled.
  const round = await turn(pacer)
  for (let index = 0; index < 4; index++) pacer.throttled(round)
  const [a = 0, b = 0] = await starts(pacer, 2)
  expect(b - a).toBe(40)
})

it("gives a turn at least once a minute, also after many throttles", async () => {
  const pacer = new RequestPacer()
  for (let index = 0; index < 20; index++) pacer.throttled(await turn(pacer))
  const [a = 0, b = 0] = await starts(pacer, 2)
  expect(b - a).toBe(60_000)
})
