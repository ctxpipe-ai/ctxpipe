import { serve } from "./shared.mjs"

// The backend tests seed users, which needs an AUTH_SECRET of 32 or more
// characters. When it is not set, this sets the test value of the CI jobs
// (ci.yaml), and the runner takes it from the process of this prerequisite
// (serve in shared.mjs). It is not a secret: it signs only test data, and a
// result does not depend on it (lanes.mjs keys no AUTH_SECRET).
await serve(import.meta.url, () => {
  process.env.AUTH_SECRET ||= "ci-auth-secret-must-be-at-least-32-chars"
})
