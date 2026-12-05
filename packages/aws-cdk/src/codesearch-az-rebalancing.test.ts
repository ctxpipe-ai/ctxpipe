import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import { expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import { TEST_DECISION_MODEL, testDomain } from "./test-fixtures"

/*
 * ECS refuses a service update when Availability Zone Rebalancing is on and
 * MaximumPercent is 100 or less (CTX-1945). The codesearch service stops its
 * old task before it starts the new one (ADR-079), so it must turn the
 * rebalancing off.
 */
it("turns off AZ rebalancing on the service that keeps MaximumPercent at 100 or less", () => {
  const app = new cdk.App()
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
  new CtxPipe(stack, "CtxPipe", {
    customDomain: testDomain(stack),
    modelProvider: { kind: "bedrock", models: { fast: "openai.gpt-5.5" } },
    decisionModel: TEST_DECISION_MODEL,
  })

  const services = Object.values(
    Template.fromStack(stack).findResources("AWS::ECS::Service"),
  ).filter((s) => s.Properties.DeploymentConfiguration?.MaximumPercent <= 100)
  // Only codesearch stops its old task before the new one starts.
  expect(services).toHaveLength(1)
  expect(services[0].Properties.AvailabilityZoneRebalancing).toBe("DISABLED")
})
