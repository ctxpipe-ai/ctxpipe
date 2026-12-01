import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import { expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import { TEST_DECISION_MODEL, testDomain } from "./test-fixtures"

/*
 * A chat turn streams its events through the load balancer. During a model
 * step or a tool run, the stream can send no bytes for more than 60 s, the
 * AWS default idle timeout. The load balancer then closes the connection,
 * and the client gets "terminated" before the answer (CTX-1926). The backend
 * closes an idle connection after 255 s (`idleTimeout` in
 * apps/backend/src/server.ts). The load balancer must close it first: else
 * it can send a request on a connection that the backend has closed (502).
 */
it("keeps a silent chat stream open for longer than 60 s, and less long than the backend", () => {
  const app = new cdk.App()
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
  new CtxPipe(stack, "CtxPipe", {
    customDomain: testDomain(stack),
    modelProvider: { kind: "bedrock", models: { fast: "openai.gpt-5.5" } },
    decisionModel: TEST_DECISION_MODEL,
  })

  const [loadBalancer] = Object.values(
    Template.fromStack(stack).findResources(
      "AWS::ElasticLoadBalancingV2::LoadBalancer",
    ),
  )
  const attributes: { Key: string; Value: string }[] =
    loadBalancer?.Properties.LoadBalancerAttributes ?? []
  const idleSeconds = Number(
    attributes.find(({ Key }) => Key === "idle_timeout.timeout_seconds")
      ?.Value ?? 60,
  )
  expect(idleSeconds).toBeGreaterThan(60)
  expect(idleSeconds).toBeLessThan(255)
})
