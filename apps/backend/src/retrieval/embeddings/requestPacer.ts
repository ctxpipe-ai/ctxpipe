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
  }

  /** The provider throttled the request of the turn `round`. */
  throttled(round: number): void {
    if (round !== this.round) return
    this.round++
    // At least one request each minute, so that a throttled request always
    // gets its next turn.
    this.rate = Math.max(this.rate / 2, 1 / 60)
    this.next = Math.max(this.next, performance.now() + 1000 / this.rate)
  }

  /**
   * Send `request` at its turn. A throttle (`isThrottle`) sends it again at
   * its next turn, with no attempt cap: a turn comes at least once a
   * minute, so a throttled caller waits and continues. Each other error
   * goes to the caller.
   */
  async send<T>(
    request: () => Promise<T>,
    isThrottle: (error: unknown) => boolean,
  ): Promise<T> {
    for (;;) {
      const round = await this.turn()
      try {
        const answer = await request()
        this.answered()
        return answer
      } catch (error) {
        if (!isThrottle(error)) throw error
        this.throttled(round)
      }
    }
  }
}

const pacers = new Map<string, RequestPacer>()

/**
 * The pacer of the requests to `model` in this process. The quota of a model
 * is for the account, so all requests of the process to one model share one
 * pacer. Another model id (for example an inference profile) has its own
 * quota, and thus its own pacer.
 */
export function pacerOf(model: string): RequestPacer {
  let pacer = pacers.get(model)
  if (!pacer) {
    pacer = new RequestPacer()
    pacers.set(model, pacer)
  }
  return pacer
}
