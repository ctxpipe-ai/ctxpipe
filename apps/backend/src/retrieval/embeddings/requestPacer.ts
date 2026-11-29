/**
 * The pace of the requests to one model in this process (CTX-1777). The
 * rate comes from the answers of the provider, so the pacer needs no quota
 * setting: each answer makes the rate 1% higher, and a throttle (429) makes
 * it half. Only one throttle of each rate halves it: a request that got its
 * turn before the last halving does not halve it again. Thus a burst of
 * throttles of the requests in flight halves the rate one time.
 *
 * The first rate is higher than the default quota of a model in a new AWS
 * account, so the pacer finds the quota with some throttles, and an account
 * with a higher quota gets its higher rate.
 */
export class RequestPacer {
  /** The requests per second. */
  private rate = 50
  /** The earliest start of the next request (`performance.now()`). */
  private next = 0
  /** The count of halvings: a request gets the round of its turn. */
  private round = 0
  /** The first throttle after the last answer. */
  private throttledSince: number | undefined

  /**
   * Wait for the turn of one request. Returns the round in which the
   * request got its turn.
   */
  async turn(): Promise<number> {
    const round = this.round
    const now = performance.now()
    const start = Math.max(now, this.next)
    this.next = start + 1000 / this.rate
    if (start > now)
      await new Promise((resolve) => setTimeout(resolve, start - now))
    return round
  }

  /** The provider answered a request. */
  answered(): void {
    this.rate = Math.min(this.rate * 1.01, 1000)
    this.throttledSince = undefined
  }

  /**
   * The provider throttled the request of the turn `round`. Returns the
   * milliseconds since the first throttle after the last answer.
   */
  throttled(round: number): number {
    const now = performance.now()
    if (round === this.round) {
      this.round++
      // At least one request each minute.
      this.rate = Math.max(this.rate / 2, 1 / 60)
      this.next = Math.max(this.next, now + 1000 / this.rate)
    }
    this.throttledSince ??= now
    return now - this.throttledSince
  }
}
