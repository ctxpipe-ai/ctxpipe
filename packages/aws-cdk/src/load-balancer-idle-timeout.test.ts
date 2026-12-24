import { readFileSync } from "node:fs"

import * as cdk from "aws-cdk-lib"
import { Match, Template } from "aws-cdk-lib/assertions"
import { expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import { TEST_DECISION_MODEL, testDomain } from "./test-fixtures"

/*
 * A chat turn streams its events through the load balancer. During a model
 * step or a tool run, the stream can send no bytes for more than 60 s, the
 * AWS default idle timeout. The load balancer then closes the connection,
 * and the client gets "terminated" before the answer (CTX-1926). The load
 * balancer must also close an idle connection before the backend does
 * (`idleTimeout` of Bun in apps/backend/src/server.ts): else it can send a
 * request on a connection that the backend has closed (502).
 */
it("keeps a silent chat stream open for 240 s, less long than the backend", () => {
  const app = new cdk.App()
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
  new CtxPipe(stack, "CtxPipe", {
    customDomain: testDomain(stack),
    modelProvider: { kind: "bedrock", models: { fast: "openai.gpt-5.5" } },
    decisionModel: TEST_DECISION_MODEL,
  })

  Template.fromStack(stack).hasResourceProperties(
    "AWS::ElasticLoadBalancingV2::LoadBalancer",
    {
      LoadBalancerAttributes: Match.arrayWith([
        { Key: "idle_timeout.timeout_seconds", Value: "240" },
      ]),
    },
  )
  const server = readFileSync(
    new URL("../../../apps/backend/src/server.ts", import.meta.url),
    "utf8",
  )
  expect(Number(/^\s*idleTimeout: (\d+),$/m.exec(server)?.[1])).toBeGreaterThan(
    240,
  )
})
