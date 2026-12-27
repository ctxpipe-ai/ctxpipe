import * as cdk from "aws-cdk-lib"
import { Match, Template } from "aws-cdk-lib/assertions"
import { describe, expect, it } from "vitest"

import { CtxPipe } from "./ctxpipe"
import {
  backendEnvironment,
  TEST_DECISION_MODEL,
  testDomain,
} from "./test-fixtures"
import type { CtxPipeConnectorSecretsProps, CtxPipeProps } from "./types"

const BEDROCK: Pick<CtxPipeProps, "modelProvider" | "decisionModel"> = {
  modelProvider: { kind: "bedrock", models: { fast: "openai.gpt-5.5" } },
  decisionModel: TEST_DECISION_MODEL,
}

function synthCtxPipe(
  connectorSecrets?: CtxPipeConnectorSecretsProps,
  models = BEDROCK,
): Template {
  const app = new cdk.App()
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "123456789012", region: "us-east-1" },
  })
  new CtxPipe(stack, "CtxPipe", {
    size: "small",
    customDomain: testDomain(stack),
    ...models,
    connectorSecrets,
  })
  return Template.fromStack(stack)
}

function findResourceByIdFragment(
  resources: Record<string, unknown>,
  fragment: string,
  exclude?: string,
): [string, Record<string, unknown>] | undefined {
  return Object.entries(resources).find(
    ([logicalId]) =>
      logicalId.includes(fragment) &&
      (exclude === undefined || !logicalId.includes(exclude)),
  ) as [string, Record<string, unknown>] | undefined
}

describe("SecretsConstruct database URL secret", () => {
  it("does not synthesize DATABASE_URL from the RDS credentials SecretValue", () => {
    const template = synthCtxPipe()
    const secrets = template.findResources("AWS::SecretsManager::Secret")
    const databaseUrlSecret = findResourceByIdFragment(
      secrets,
      "DatabaseUrlSecret",
      "Runtime",
    )

    expect(databaseUrlSecret).toBeDefined()
    const properties = databaseUrlSecret?.[1].Properties as
      | Record<string, unknown>
      | undefined
    expect(properties).toBeDefined()
    expect(properties).not.toHaveProperty("SecretString")
    expect(properties?.SecretObject).toBeUndefined()
    const generateSecretString = properties?.GenerateSecretString as
      | Record<string, unknown>
      | undefined
    expect(generateSecretString?.SecretStringTemplate ?? "").not.toContain(
      "postgresql://",
    )
    expect(JSON.stringify(generateSecretString ?? {})).not.toContain("password")
  })

  it("generates the ctxpipe_app password once in Secrets Manager", () => {
    const template = synthCtxPipe()
    const secrets = template.findResources("AWS::SecretsManager::Secret")
    const appCredentials = findResourceByIdFragment(
      secrets,
      "AppDatabaseCredentialsSecret",
    )
    expect(appCredentials).toBeDefined()
    const properties = appCredentials?.[1].Properties as
      | Record<string, unknown>
      | undefined
    const generateSecretString = properties?.GenerateSecretString as
      | Record<string, unknown>
      | undefined
    expect(generateSecretString?.GenerateStringKey).toBe("password")
    expect(generateSecretString?.ExcludePunctuation).toBe(true)
    expect(String(generateSecretString?.SecretStringTemplate)).toContain(
      "ctxpipe_app",
    )
  })

  it("writes owner and runtime DATABASE_URL at deploy time via custom resources", () => {
    const template = synthCtxPipe()
    template.hasResourceProperties("AWS::CloudFormation::CustomResource", {
      Username: "ctxpipe",
      DatabaseName: "ctxpipe",
      DbCredentialsSecretArn: Match.anyValue(),
      DatabaseUrlSecretArn: Match.anyValue(),
      DbHost: Match.anyValue(),
      DbPort: Match.anyValue(),
    })
    template.hasResourceProperties("AWS::CloudFormation::CustomResource", {
      Username: "ctxpipe_app",
      DatabaseName: "ctxpipe",
      DbCredentialsSecretArn: Match.anyValue(),
      DatabaseUrlSecretArn: Match.anyValue(),
      DbHost: Match.anyValue(),
      DbPort: Match.anyValue(),
    })
  })

  it("runs migrations only after the owner database URL writer completes", () => {
    const template = synthCtxPipe()
    const customResources = template.findResources(
      "AWS::CloudFormation::CustomResource",
    )
    const migrateResource = findResourceByIdFragment(
      customResources,
      "RunMigrations",
    )
    const ownerUrlWriter = findResourceByIdFragment(
      customResources,
      "DatabaseUrlWriter",
      "Runtime",
    )

    expect(migrateResource).toBeDefined()
    expect(ownerUrlWriter).toBeDefined()

    const dependsOn = migrateResource?.[1].DependsOn
    expect(dependsOn).toBeDefined()
    const dependsOnList = Array.isArray(dependsOn) ? dependsOn : [dependsOn]
    expect(dependsOnList).toEqual(expect.arrayContaining([ownerUrlWriter?.[0]]))
  })

  it("rewrites the runtime DATABASE_URL after migrate completes", () => {
    const template = synthCtxPipe()
    const customResources = template.findResources(
      "AWS::CloudFormation::CustomResource",
    )
    const migrateResource = findResourceByIdFragment(
      customResources,
      "RunMigrations",
    )
    const runtimeWriter = findResourceByIdFragment(
      customResources,
      "RuntimeDatabaseUrlWriter",
    )

    expect(migrateResource).toBeDefined()
    expect(runtimeWriter).toBeDefined()

    const dependsOn = runtimeWriter?.[1].DependsOn
    const dependsOnList = Array.isArray(dependsOn) ? dependsOn : [dependsOn]
    expect(dependsOnList).toEqual(
      expect.arrayContaining([migrateResource?.[0]]),
    )
  })

  it("injects owner DATABASE_URL and ctxpipe_app password into the migrate task only", () => {
    const template = synthCtxPipe()
    const taskDefinitions = Object.entries(
      template.findResources("AWS::ECS::TaskDefinition"),
    )
    const migrateTask = taskDefinitions.find(([, resource]) =>
      JSON.stringify(resource).includes("ctxpipe-migrate"),
    )
    expect(migrateTask).toBeDefined()
    const migrateJson = JSON.stringify(migrateTask?.[1])
    expect(migrateJson).toContain("DATABASE_APP_PASSWORD")
    expect(migrateJson).toContain("DATABASE_URL")

    const backendTask = taskDefinitions.find(([, resource]) =>
      JSON.stringify(resource).includes("ctxpipe-backend"),
    )
    expect(backendTask).toBeDefined()
    const backendJson = JSON.stringify(backendTask?.[1])
    expect(backendJson).toContain("DATABASE_URL")
    expect(backendJson).not.toContain("DATABASE_APP_PASSWORD")
  })

  it("keeps the owner URL in the main-era DatabaseUrlSecret, and gives the new tasks RuntimeDatabaseUrlSecret", () => {
    const template = synthCtxPipe()
    const secrets = template.findResources("AWS::SecretsManager::Secret")
    // The construct path of main, so that the deploy updates main's secret
    // in place and main's task definitions keep reading it.
    const [ownerSecretId] =
      findResourceByIdFragment(secrets, "CtxPipeSecretsDatabaseUrlSecret") ?? []
    const [runtimeSecretId] =
      findResourceByIdFragment(
        secrets,
        "CtxPipeSecretsRuntimeDatabaseUrlSecret",
      ) ?? []
    expect(ownerSecretId).toMatch(
      /^CtxPipeSecretsDatabaseUrlSecret[0-9A-F]{8}$/,
    )
    expect(runtimeSecretId).toBeDefined()

    // The owner writer writes the main-era secret. Only the writer that runs
    // after migrate writes the app URL, and only into the new secret.
    template.hasResourceProperties("AWS::CloudFormation::CustomResource", {
      Username: "ctxpipe",
      DatabaseUrlSecretArn: { Ref: ownerSecretId },
    })
    template.hasResourceProperties("AWS::CloudFormation::CustomResource", {
      Username: "ctxpipe_app",
      DatabaseUrlSecretArn: { Ref: runtimeSecretId },
    })
    const writers = Object.values(
      template.findResources("AWS::CloudFormation::CustomResource"),
    ).filter((resource) =>
      JSON.stringify(resource).includes(
        `"DatabaseUrlSecretArn":{"Ref":"${ownerSecretId}"}`,
      ),
    )
    expect(
      writers.map(
        (writer) => (writer.Properties as { Username: string }).Username,
      ),
    ).toEqual(["ctxpipe"])

    const databaseUrlSource = (logPrefix: string) => {
      const task = Object.values(
        template.findResources("AWS::ECS::TaskDefinition"),
      ).find((resource) => JSON.stringify(resource).includes(`"${logPrefix}"`))
      const containers = (
        task?.Properties as {
          ContainerDefinitions: Array<{
            Secrets?: Array<{ Name: string; ValueFrom: unknown }>
          }>
        }
      ).ContainerDefinitions
      const secret = containers
        .flatMap((container) => container.Secrets ?? [])
        .find((entry) => entry.Name === "DATABASE_URL")
      return JSON.stringify(secret?.ValueFrom)
    }
    for (const service of [
      "ctxpipe-backend",
      "ctxpipe-worker",
      "ctxpipe-codesearch",
    ]) {
      expect(databaseUrlSource(service), service).toContain(
        `"Ref":"${runtimeSecretId}"`,
      )
    }
    expect(databaseUrlSource("ctxpipe-migrate")).toContain(
      `"Ref":"${ownerSecretId}"`,
    )
  })

  it("injects Linear connector settings into backend and worker tasks", () => {
    const template = synthCtxPipe({
      linearClientId: cdk.SecretValue.unsafePlainText("linear-client"),
      linearClientSecret: cdk.SecretValue.unsafePlainText("linear-secret"),
      linearRedirectUri: cdk.SecretValue.unsafePlainText(
        "https://app.example.com/api/v1/integrations/linear/callback",
      ),
      linearWebhookSecret: cdk.SecretValue.unsafePlainText("webhook-secret"),
    })
    const taskDefinitions = Object.values(
      template.findResources("AWS::ECS::TaskDefinition"),
    )

    for (const variable of [
      "LINEAR_CLIENT_ID",
      "LINEAR_CLIENT_SECRET",
      "LINEAR_REDIRECT_URI",
      "LINEAR_WEBHOOK_SECRET",
    ]) {
      expect(
        taskDefinitions.filter((definition) =>
          JSON.stringify(definition).includes(variable),
        ),
      ).toHaveLength(2)
    }
  })
})

describe("SecretsConstruct decision model", () => {
  const containers = (template: Template) =>
    Object.values(template.findResources("AWS::ECS::TaskDefinition")).flatMap(
      (definition) =>
        (
          definition as {
            Properties: {
              ContainerDefinitions: {
                Name: string
                Environment?: { Name: string; Value: unknown }[]
                Secrets?: { Name: string; ValueFrom: unknown }[]
              }[]
            }
          }
        ).Properties.ContainerDefinitions,
    )

  it("gives the backend and the worker of a Bedrock install the decision model and its key", () => {
    const template = synthCtxPipe(undefined, {
      ...BEDROCK,
      decisionModel: {
        provider: "gemini",
        apiKey: cdk.SecretValue.unsafePlainText("gemini-key"),
        model: "gemini-decision-1",
      },
    })
    const secret = findResourceByIdFragment(
      template.findResources("AWS::SecretsManager::Secret"),
      "DecisionModelSecret",
    )
    expect(secret).toBeDefined()
    const [secretId] = secret ?? []

    const withDecision = containers(template).filter((container) =>
      container.Environment?.some(
        (variable) => variable.Name === "DECISION_MODEL_PROVIDER",
      ),
    )
    expect(withDecision.map((container) => container.Name).sort()).toEqual([
      "backend",
      "worker",
    ])
    for (const container of withDecision) {
      expect(container.Environment).toEqual(
        expect.arrayContaining([
          { Name: "DECISION_MODEL_PROVIDER", Value: "gemini" },
          { Name: "DECISION_MODEL_NAME", Value: "gemini-decision-1" },
        ]),
      )
      expect(
        container.Environment?.some(
          (variable) => variable.Name === "DECISION_MODEL_URL",
        ),
      ).toBe(false)
      const key = container.Secrets?.find(
        (variable) => variable.Name === "DECISION_MODEL_API_KEY",
      )
      expect(JSON.stringify(key?.ValueFrom)).toContain(`"Ref":"${secretId}"`)
    }
  })

  it("sets no decision model setting on OpenRouter when decisionModel is not given", () => {
    const template = synthCtxPipe(undefined, {
      modelProvider: {
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: cdk.SecretValue.unsafePlainText("model-key"),
        models: { fast: "openai/gpt-6-luna" },
      },
    })
    expect(
      findResourceByIdFragment(
        template.findResources("AWS::SecretsManager::Secret"),
        "DecisionModelSecret",
      ),
    ).toBeUndefined()
    expect(JSON.stringify(containers(template))).not.toContain("DECISION_MODEL")
  })

  it("refuses a blank decision model ID", () => {
    expect(() =>
      synthCtxPipe(undefined, {
        ...BEDROCK,
        decisionModel: {
          provider: "openai",
          apiKey: cdk.SecretValue.unsafePlainText("key"),
          model: "  ",
        },
      }),
    ).toThrow("decisionModel.model must not be blank")
  })
})

describe("SecretsConstruct connector secrets", () => {
  it("injects Notion OAuth and webhook secrets into service tasks", () => {
    const template = synthCtxPipe({
      notionClientId: cdk.SecretValue.unsafePlainText("notion-client-id"),
      notionClientSecret: cdk.SecretValue.unsafePlainText(
        "notion-client-secret",
      ),
      notionWebhookSecret: cdk.SecretValue.unsafePlainText(
        "notion-webhook-secret",
      ),
    })

    for (const name of [
      "NOTION_CLIENT_ID",
      "NOTION_CLIENT_SECRET",
      "NOTION_WEBHOOK_SECRET",
    ]) {
      template.hasResourceProperties("AWS::ECS::TaskDefinition", {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            Secrets: Match.arrayWith([
              Match.objectLike({
                Name: name,
                ValueFrom: Match.anyValue(),
              }),
            ]),
          }),
        ]),
      })
    }
  })

  it("injects PagerDuty OAuth secrets into service tasks", () => {
    const template = synthCtxPipe({
      pagerdutyClientId: cdk.SecretValue.unsafePlainText("pagerduty-client-id"),
      pagerdutyClientSecret: cdk.SecretValue.unsafePlainText(
        "pagerduty-client-secret",
      ),
      pagerdutyRedirectUri: cdk.SecretValue.unsafePlainText(
        "https://app.example.com/api/v1/integrations/pagerduty/callback",
      ),
    })

    for (const name of [
      "PAGERDUTY_CLIENT_ID",
      "PAGERDUTY_CLIENT_SECRET",
      "PAGERDUTY_REDIRECT_URI",
    ]) {
      template.hasResourceProperties("AWS::ECS::TaskDefinition", {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            Secrets: Match.arrayWith([
              Match.objectLike({
                Name: name,
                ValueFrom: Match.anyValue(),
              }),
            ]),
          }),
        ]),
      })
    }
  })

  it("injects the Google Drive settings into service tasks", () => {
    const template = synthCtxPipe({
      googleDriveClientId: cdk.SecretValue.unsafePlainText("client-id"),
      googleDriveClientSecret: cdk.SecretValue.unsafePlainText("client-secret"),
      googleDrivePickerApiKey: cdk.SecretValue.unsafePlainText("picker-key"),
    })

    for (const name of [
      "GOOGLE_DRIVE_CLIENT_ID",
      "GOOGLE_DRIVE_CLIENT_SECRET",
      "GOOGLE_DRIVE_PICKER_API_KEY",
    ]) {
      template.hasResourceProperties("AWS::ECS::TaskDefinition", {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            Secrets: Match.arrayWith([
              Match.objectLike({
                Name: name,
                ValueFrom: Match.anyValue(),
              }),
            ]),
          }),
        ]),
      })
    }
  })

  it("injects the Microsoft Entra settings into service tasks", () => {
    const template = synthCtxPipe({
      microsoftEntraClientId: cdk.SecretValue.unsafePlainText("client-id"),
      microsoftEntraClientSecret:
        cdk.SecretValue.unsafePlainText("client-secret"),
      microsoftEntraTenantId: cdk.SecretValue.unsafePlainText("tenant-id"),
      microsoftTeamsBotTenantId: cdk.SecretValue.unsafePlainText("bot-tenant"),
    })

    for (const name of [
      "MICROSOFT_ENTRA_CLIENT_ID",
      "MICROSOFT_ENTRA_CLIENT_SECRET",
      "MICROSOFT_ENTRA_TENANT_ID",
      "MICROSOFT_TEAMS_BOT_TENANT_ID",
    ]) {
      template.hasResourceProperties("AWS::ECS::TaskDefinition", {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({
            Secrets: Match.arrayWith([
              Match.objectLike({
                Name: name,
                ValueFrom: Match.anyValue(),
              }),
            ]),
          }),
        ]),
      })
    }
  })
})

describe("the GitHub App slug of the backend", () => {
  it("is a plain variable from connectorSecrets.githubAppSlug, so that install links open the operator's app", () => {
    expect(
      backendEnvironment(synthCtxPipe({ githubAppSlug: "example-ctxpipe" }))
        .GITHUB_APP_SLUG,
    ).toBe("example-ctxpipe")
    // Without it, the backend uses the slug of the hosted app.
    expect(backendEnvironment(synthCtxPipe())).not.toHaveProperty(
      "GITHUB_APP_SLUG",
    )
  })
})
