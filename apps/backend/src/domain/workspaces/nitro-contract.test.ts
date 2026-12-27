import { describe, expect, it } from "vitest"

import {
  CONFIG_MAX_BYTES,
  CONFIG_URL_ENV,
  EXIT,
  parseConfig,
  PROXY_CA_PATH,
  SESSION_MAX_MS,
  START_MARKER_URL_ENV,
} from "../../../../../scripts/chat-sandbox/session-agent.mjs"
import {
  AGENT_CONFIG_MAX_BYTES,
  AGENT_CONFIG_URL_ENV,
  AGENT_EXIT_CODE,
  AGENT_SESSION_MAX_MS,
  AGENT_START_MARKER_URL_ENV,
  type AgentConfig,
  agentConfigSchema,
} from "./nitro-contract.js"

/*
 * The session agent is a plain ESM file of the sandbox image, with no
 * dependency: it cannot import the contract. These checks keep its copy of
 * the contract the same as the broker's.
 */

const CA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"
const valid: AgentConfig = {
  version: 1,
  proxyUrl: "http://session@10.0.0.5:14322",
  proxyCaPem: CA,
  channelUrl:
    "http://ip-10-0-1-7.us-west-2.compute.internal:14330/sandbox-channel/v1",
  channelProxyUrl: "http://channel@10.0.0.5:14322",
}

describe("the session agent and the broker read one contract", () => {
  it("has the same env names, exit codes and limits", () => {
    expect(CONFIG_URL_ENV).toBe(AGENT_CONFIG_URL_ENV)
    expect(START_MARKER_URL_ENV).toBe(AGENT_START_MARKER_URL_ENV)
    expect(EXIT).toEqual(AGENT_EXIT_CODE)
    expect(SESSION_MAX_MS).toBe(AGENT_SESSION_MAX_MS)
    expect(CONFIG_MAX_BYTES).toBe(AGENT_CONFIG_MAX_BYTES)
    expect(PROXY_CA_PATH).toBe("/tmp/ctxpipe-proxy-ca.pem")
  })

  it.each([
    ["a valid config", valid],
    [
      "a proxy credential with a password",
      { ...valid, proxyUrl: "http://s:p@vault:14322" },
    ],
    [
      "an https channel",
      { ...valid, channelUrl: "https://backend/sandbox-channel/v1" },
    ],
    ["an extra key", { ...valid, repository: "acme/repo" }],
    ["another version", { ...valid, version: 2 }],
    [
      "a proxy with no credential",
      { ...valid, proxyUrl: "http://vault:14322" },
    ],
    [
      "a channel with a credential",
      { ...valid, channelUrl: "http://u@backend:1/c" },
    ],
    [
      "a channel with a query",
      { ...valid, channelUrl: "http://backend:1/c?x=1" },
    ],
    [
      "a channel with a fragment",
      { ...valid, channelUrl: "http://backend:1/c#x" },
    ],
    ["a channel that is not http", { ...valid, channelUrl: "ftp://backend/c" }],
    [
      "a channel proxy with no credential",
      { ...valid, channelProxyUrl: "http://vault:14322" },
    ],
    [
      "a CA that is not a certificate",
      { ...valid, proxyCaPem: "-----BEGIN PRIVATE KEY-----" },
    ],
    [
      "a CA longer than 8 KiB",
      { ...valid, proxyCaPem: `${CA}${"x".repeat(8 * 1024)}` },
    ],
    ["a missing key", { version: 1, proxyUrl: valid.proxyUrl, proxyCaPem: CA }],
  ])("gives the same verdict on %s", (_name, config) => {
    const broker = agentConfigSchema.safeParse(config).success
    const agent = parseConfig(JSON.stringify(config)) !== undefined
    expect(agent).toBe(broker)
  })
})
