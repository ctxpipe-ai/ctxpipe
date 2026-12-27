import { describe, expect, it } from "vitest"

import { parseEnv } from "./env.js"

describe("parseEnv Microsoft Entra optional settings", () => {
  it("treats empty Microsoft Entra settings as unset", () => {
    const env = parseEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://localhost:5432/ctxpipe",
      AUTH_SECRET: "abcdefghijklmnopqrstuvwxyz123456",
      MICROSOFT_ENTRA_CLIENT_ID: "",
      MICROSOFT_ENTRA_CLIENT_SECRET: "",
      MICROSOFT_ENTRA_TENANT_ID: "",
      MICROSOFT_TEAMS_BOT_TENANT_ID: "",
    })
    expect(env.MICROSOFT_ENTRA_CLIENT_ID).toBeUndefined()
    expect(env.MICROSOFT_ENTRA_CLIENT_SECRET).toBeUndefined()
    expect(env.MICROSOFT_ENTRA_TENANT_ID).toBeUndefined()
    expect(env.MICROSOFT_TEAMS_BOT_TENANT_ID).toBeUndefined()
  })
})
