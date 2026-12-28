import { describe, expect, it } from "vitest"

import { parseEnv } from "./env.js"

describe("parseEnv Google Drive optional settings", () => {
  it("treats empty Google Drive settings as unset", () => {
    const env = parseEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://localhost:5432/ctxpipe",
      AUTH_SECRET: "abcdefghijklmnopqrstuvwxyz123456",
      GOOGLE_DRIVE_CLIENT_ID: "",
      GOOGLE_DRIVE_CLIENT_SECRET: "",
      GOOGLE_DRIVE_PICKER_API_KEY: "",
    })
    expect(env.GOOGLE_DRIVE_CLIENT_ID).toBeUndefined()
    expect(env.GOOGLE_DRIVE_CLIENT_SECRET).toBeUndefined()
    expect(env.GOOGLE_DRIVE_PICKER_API_KEY).toBeUndefined()
  })
})
