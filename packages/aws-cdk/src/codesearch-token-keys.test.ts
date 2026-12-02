import * as crypto from "node:crypto"

import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import { TEST_DECISION_MODEL, testDomain } from "./test-fixtures"

function synth(): Template {
  const app = new cdk.App()
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
  new CtxPipe(stack, "CtxPipe", {
    size: "small",
    customDomain: testDomain(stack),
    modelProvider: { kind: "bedrock", models: { fast: "openai.gpt-5.5" } },
    decisionModel: TEST_DECISION_MODEL,
  })
  return Template.fromStack(stack)
}

const template = synth()

type Container = {
  Name: string
  Secrets?: Array<{ Name: string; ValueFrom: unknown }>
}

/** The logical id of the task definition that holds a container. */
function taskOf(name: string): string {
  const found = Object.entries(
    template.findResources("AWS::ECS::TaskDefinition"),
  ).find(([, resource]) =>
    (
      resource.Properties as { ContainerDefinitions: Container[] }
    ).ContainerDefinitions.some((entry) => entry.Name === name),
  )
  if (!found) throw new Error(`no container ${name}`)
  return found[0]
}

function container(name: string): Container {
  const task = template.findResources("AWS::ECS::TaskDefinition")[taskOf(name)]
  return (
    task?.Properties as { ContainerDefinitions: Container[] }
  ).ContainerDefinitions.find((entry) => entry.Name === name) as Container
}

/** The logical id of the secret that a container reads into `variable`. */
function secretOf(name: string, variable: string): string | undefined {
  const source = JSON.stringify(
    container(name).Secrets?.find((entry) => entry.Name === variable)
      ?.ValueFrom,
  )
  return source?.match(/"Ref":"([^"]+)"/)?.[1]
}

/** The logical ids of the policies that a container's execution role has. */
function executionPolicies(name: string): string {
  const task = template.findResources("AWS::ECS::TaskDefinition")[taskOf(name)]
  const role = JSON.stringify(
    (task?.Properties as { ExecutionRoleArn: unknown }).ExecutionRoleArn,
  ).match(/"([^"]+ExecutionRole[^"]*)"/)?.[1]
  expect(role, name).toBeDefined()
  return JSON.stringify(
    Object.values(template.findResources("AWS::IAM::Policy")).filter((policy) =>
      JSON.stringify((policy.Properties as { Roles: unknown }).Roles).includes(
        `"${role}"`,
      ),
    ),
  )
}

describe("the codesearch token keys of the construct", () => {
  it("gives the private key to the backend and the worker, and only the public keys to codesearch", () => {
    const privateKey = secretOf("backend", "CODESEARCH_TOKEN_PRIVATE_KEY")
    const publicKeys = secretOf("codesearch", "CODESEARCH_TOKEN_PUBLIC_KEYS")
    expect(privateKey).toBeDefined()
    expect(publicKeys).toBeDefined()
    expect(privateKey).not.toBe(publicKeys)
    expect(secretOf("worker", "CODESEARCH_TOKEN_PRIVATE_KEY")).toBe(privateKey)
    expect(
      container("codesearch").Secrets?.map((entry) => entry.Name),
    ).not.toContain("CODESEARCH_TOKEN_PRIVATE_KEY")
    expect(executionPolicies("codesearch")).toContain(`"${publicKeys}"`)
    expect(executionPolicies("codesearch")).not.toContain(`"${privateKey}"`)
  })

  it("starts the backend and the worker after codesearch, so that codesearch accepts their new tokens", () => {
    const services = template.findResources("AWS::ECS::Service")
    const idOf = (name: string) =>
      Object.entries(services).find(([, resource]) =>
        JSON.stringify(resource.Properties).includes(
          `"TaskDefinition":{"Ref":"${taskOf(name)}"}`,
        ),
      )?.[0]
    const codesearch = idOf("codesearch")
    expect(codesearch).toBeDefined()
    for (const name of ["backend", "worker"]) {
      const service = services[idOf(name) ?? ""]
      expect(service?.DependsOn, name).toContain(codesearch)
    }
  })
})

type KeysEvent = {
  RequestType: "Create" | "Update" | "Delete"
  PhysicalResourceId?: string
  ResourceProperties: Record<string, string>
}

// Loads the inline handler from the synthesized template. Only the AWS SDK is faked.
function loadKeysHandler(stored: Map<string, string>) {
  const code = Object.values(template.findResources("AWS::Lambda::Function"))
    .map(
      (resource) =>
        (resource.Properties as { Code?: { ZipFile?: string } }).Code?.ZipFile,
    )
    .find((zipFile) => zipFile?.includes("CODESEARCH_TOKEN_PRIVATE_KEY"))
  if (!code) throw new Error("token keys function code not found")

  class GetSecretValueCommand {
    constructor(readonly input: { SecretId: string }) {}
  }
  class PutSecretValueCommand {
    constructor(readonly input: { SecretId: string; SecretString: string }) {}
  }
  class FakeClient {
    async send(command: object) {
      if (command instanceof PutSecretValueCommand) {
        stored.set(command.input.SecretId, command.input.SecretString)
        return {}
      }
      const { SecretId } = (command as GetSecretValueCommand).input
      const value = stored.get(SecretId)
      if (value === undefined)
        throw Object.assign(new Error("no value"), {
          name: "ResourceNotFoundException",
        })
      return { SecretString: value }
    }
  }
  const fakeSdk = {
    SecretsManagerClient: FakeClient,
    GetSecretValueCommand,
    PutSecretValueCommand,
  }
  const exportsObject: {
    handler?: (event: KeysEvent) => Promise<{ PhysicalResourceId: string }>
  } = {}
  new Function("require", "exports", code)(
    (name: string) => (name === "node:crypto" ? crypto : fakeSdk),
    exportsObject,
  )
  if (!exportsObject.handler) throw new Error("handler not exported")
  return exportsObject.handler
}

const ResourceProperties = {
  PrivateKeySecretArn: "arn:private",
  PublicKeysSecretArn: "arn:public",
}

describe("the codesearch token keys handler", () => {
  it("writes a new Ed25519 key pair on Create", async () => {
    const stored = new Map<string, string>()
    await loadKeysHandler(stored)({ RequestType: "Create", ResourceProperties })

    const privatePem = JSON.parse(stored.get("arn:private") ?? "{}")
      .CODESEARCH_TOKEN_PRIVATE_KEY as string
    const publicPem = JSON.parse(stored.get("arn:public") ?? "{}")
      .CODESEARCH_TOKEN_PUBLIC_KEYS as string
    const privateKey = crypto.createPrivateKey(privatePem)
    expect(privateKey.asymmetricKeyType).toBe("ed25519")
    expect(
      crypto
        .createPublicKey(privateKey)
        .export({ format: "pem", type: "spki" }),
    ).toBe(publicPem)
  })

  it("keeps the key pair on Update", async () => {
    const stored = new Map<string, string>()
    const handler = loadKeysHandler(stored)
    await handler({ RequestType: "Create", ResourceProperties })
    const before = new Map(stored)

    await handler({
      RequestType: "Update",
      PhysicalResourceId: "codesearch-token-keys",
      ResourceProperties,
    })
    expect(stored).toEqual(before)
  })

  it("writes nothing on Delete", async () => {
    const stored = new Map<string, string>()
    await loadKeysHandler(stored)({
      RequestType: "Delete",
      PhysicalResourceId: "codesearch-token-keys",
      ResourceProperties,
    })
    expect(stored.size).toBe(0)
  })
})
