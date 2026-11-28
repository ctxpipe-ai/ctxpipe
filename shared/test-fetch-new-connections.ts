// A vitest setup file: in tests, fetch opens a new connection for each
// request and keeps no idle sockets.
//
// MSW 3 answers fetch through mocked sockets, which undici keeps alive. On a
// reused socket undici sends the next request only after a `setTimeout(0)`.
// When a test fakes `setTimeout`, that timer runs only when the test
// advances the clock, so a request would hang depending on the sockets that
// earlier tests left in the pool. Node's fetch uses the global dispatcher
// that undici sets here.

import { Agent, setGlobalDispatcher } from "undici"

// `pipelining: 0` turns keep-alive off.
setGlobalDispatcher(new Agent({ pipelining: 0 }))
