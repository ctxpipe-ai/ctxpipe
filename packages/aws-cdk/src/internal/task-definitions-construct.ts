import { Duration, Stack } from "aws-cdk-lib"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as iam from "aws-cdk-lib/aws-iam"
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"
import { Construct } from "constructs"

import {
  buildModelContainerConfig,
  checkKnowledgePlaneSettings,
} from "../model-provider"
import type {
  TaskDefinitionsConstructProps,
  TaskDefinitionsResources,
} from "./contracts"
import { addSandboxHostClient } from "./sandbox-host-construct"

function otelExportEnvironment(
  endpoint: string,
  resourceAttributes: string | undefined,
  serviceName: string,
): Record<string, string> {
  if (!endpoint) return {}
  return {
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${endpoint}/v1/traces`,
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${endpoint}/v1/logs`,
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${endpoint}/v1/metrics`,
    ...(resourceAttributes
      ? { OTEL_RESOURCE_ATTRIBUTES: resourceAttributes }
      : {}),
    OTEL_SERVICE_NAME: serviceName,
  }
}

export class TaskDefinitionsConstruct extends Construct {
  public readonly resources: TaskDefinitionsResources

  public constructor(
    scope: Construct,
    id: string,
    props: TaskDefinitionsConstructProps,
  ) {
    super(scope, id)

    const appUrl = `https://${props.customDomain.domainName}`
    const decisionModelSecret = props.secrets.decisionModelSecret
    const modelContainerConfig = buildModelContainerConfig(
      {
        ...props.resolvedModel,
        ...(props.secrets.modelProviderSecret
          ? {
              consumerApiKeyBinding: {
                secret: props.secrets.modelProviderSecret,
                field: "API_KEY",
              },
            }
          : {}),
      },
      // `decisionModel` has a required key, so the secret is there.
      props.resolvedDecisionModel &&
        decisionModelSecret && {
          ...props.resolvedDecisionModel,
          apiKeyBinding: { secret: decisionModelSecret, field: "API_KEY" },
        },
    )
    checkKnowledgePlaneSettings(modelContainerConfig)

    const otelEndpoint = props.otel?.endpoint.trim().replace(/\/+$/, "") ?? ""
    if (props.otel && !otelEndpoint) {
      throw new Error("otel.endpoint must be a non-blank OTLP/HTTP base URL")
    }
    const otelResourceAttributes =
      props.otel?.resourceAttributes?.trim() || undefined
    const otelHeadersSecret =
      otelEndpoint && props.otel?.headers
        ? new secretsmanager.Secret(this, "OtelHeadersSecret", {
            secretObjectValue: {
              OTEL_EXPORTER_OTLP_HEADERS: props.otel.headers,
            },
          })
        : undefined
    const otelHeaderSecrets: Record<string, ecs.Secret> = otelHeadersSecret
      ? {
          OTEL_EXPORTER_OTLP_HEADERS: ecs.Secret.fromSecretsManager(
            otelHeadersSecret,
            "OTEL_EXPORTER_OTLP_HEADERS",
          ),
        }
      : {}

    const backendTask = new ecs.FargateTaskDefinition(this, "BackendTask", {
      memoryLimitMiB: props.sizeProfile.tasks.backend.memoryLimitMiB,
      cpu: props.sizeProfile.tasks.backend.cpu,
    })
    const workerTask = new ecs.FargateTaskDefinition(this, "WorkerTask", {
      memoryLimitMiB: props.sizeProfile.tasks.worker.memoryLimitMiB,
      cpu: props.sizeProfile.tasks.worker.cpu,
    })
    const uiTask = new ecs.FargateTaskDefinition(this, "UiTask", {
      memoryLimitMiB: props.sizeProfile.tasks.ui.memoryLimitMiB,
      cpu: props.sizeProfile.tasks.ui.cpu,
    })
    const codesearchTask = new ecs.FargateTaskDefinition(
      this,
      "CodesearchTask",
      {
        memoryLimitMiB: props.sizeProfile.tasks.codesearch.memoryLimitMiB,
        cpu: props.sizeProfile.tasks.codesearch.cpu,
        // A new role for the data of layout 3 (CTX-1898).
        taskRole: new iam.Role(this, "CodesearchTaskRoleV3", {
          assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
        }),
      },
    )
    if (
      props.resolvedModel.kind === "bedrock" &&
      props.resolvedModel.taskRolePolicy
    ) {
      backendTask.taskRole.addToPrincipalPolicy(
        props.resolvedModel.taskRolePolicy,
      )
      workerTask.taskRole.addToPrincipalPolicy(
        props.resolvedModel.taskRolePolicy,
      )
    }

    // Only the backend sends mail (the auth callbacks). It uses the SES API
    // with its task role (no IAM user).
    const { account, partition, region } = Stack.of(this)
    // One statement covers the sender identity and, in the SES sandbox, the
    // identity of each recipient, which SES authorizes too.
    backendTask.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["ses:SendEmail", "ses:SendRawEmail"],
        resources: [`arn:${partition}:ses:${region}:${account}:identity/*`],
        conditions: {
          StringEquals: { "ses:FromAddress": props.email.fromAddress },
        },
      }),
    )

    codesearchTask.addVolume({
      name: "codesearch-data",
      efsVolumeConfiguration: {
        fileSystemId: props.dataPlane.codesearchFileSystem.fileSystemId,
        transitEncryption: "ENABLED",
        authorizationConfig: {
          accessPointId: props.dataPlane.codesearchAccessPoint.accessPointId,
          iam: "ENABLED",
        },
      },
    })
    // Only through the access point: no grant of the file system root.
    codesearchTask.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        // ClientRootAccess: the root broker changes the owners of the files
        // of the sandbox jobs (ADR-079, decision 2). Without it, EFS maps
        // root to an anonymous user, and no owner change works.
        actions: [
          "elasticfilesystem:ClientMount",
          "elasticfilesystem:ClientWrite",
          "elasticfilesystem:ClientRootAccess",
        ],
        resources: [props.dataPlane.codesearchFileSystem.fileSystemArn],
        conditions: {
          StringEquals: {
            "elasticfilesystem:AccessPointArn":
              props.dataPlane.codesearchAccessPoint.accessPointArn,
          },
        },
      }),
    )

    // Pulled by the sandbox host's daemon on first chat; same release tag.
    const chatSandboxImage = `ghcr.io/ctxpipe-ai/chat-sandbox:${props.defaultImageTag}`
    const backendImage = ecs.ContainerImage.fromRegistry(
      `ghcr.io/ctxpipe-ai/backend:${props.defaultImageTag}`,
    )
    const backendContainer = backendTask.addContainer("backend", {
      image: backendImage,
      environment: {
        NODE_ENV: "production",
        PORT: "3000",
        AUTH_BASE_URL: appUrl,
        AUTH_ALLOWED_ORIGINS: appUrl,
        UI_PROXY_URL: "http://ui.ctxpipe.local:3002",
        CODESEARCH_URL: "http://codesearch.ctxpipe.local:3001",
        SANDBOX_CHAT_IMAGE: chatSandboxImage,
        EMAIL_TRANSPORT: "ses",
        EMAIL_FROM_ADDRESS: props.email.fromAddress,
        // Only the backend makes the install links of the GitHub App.
        ...(props.githubAppSlug?.trim() && {
          GITHUB_APP_SLUG: props.githubAppSlug.trim(),
        }),
        ...modelContainerConfig.environment,
        ...otelExportEnvironment(
          otelEndpoint,
          otelResourceAttributes,
          "backend",
        ),
      },
      secrets: {
        AUTH_SECRET: ecs.Secret.fromSecretsManager(
          props.secrets.authSecret,
          "AUTH_SECRET",
        ),
        CODESEARCH_TOKEN_PRIVATE_KEY: ecs.Secret.fromSecretsManager(
          props.secrets.codesearchTokenPrivateKeySecret,
          "CODESEARCH_TOKEN_PRIVATE_KEY",
        ),
        DATABASE_URL: ecs.Secret.fromSecretsManager(
          props.secrets.runtimeDatabaseUrlSecret,
          "DATABASE_URL",
        ),
        // The backend only reads the knowledge store (ADR-066 decision 9).
        CLICKHOUSE_URL: ecs.Secret.fromSecretsManager(
          props.secrets.clickhouseReaderUrlSecret,
          "CLICKHOUSE_URL",
        ),
        ...modelContainerConfig.secrets,
        ...props.secrets.connectorEnv,
        ...otelHeaderSecrets,
      },
      portMappings: [{ containerPort: 3000 }],
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "ctxpipe-backend" }),
    })

    const workerImage = ecs.ContainerImage.fromRegistry(
      `ghcr.io/ctxpipe-ai/worker:${props.defaultImageTag}`,
    )
    const workerContainer = workerTask.addContainer("worker", {
      image: workerImage,
      environment: {
        NODE_ENV: "production",
        AUTH_BASE_URL: appUrl,
        AUTH_ALLOWED_ORIGINS: appUrl,
        UI_PROXY_URL: "http://ui.ctxpipe.local:3002",
        CODESEARCH_URL: "http://codesearch.ctxpipe.local:3001",
        OPENWORKFLOW_CONCURRENCY: String(
          props.sizeProfile.concurrency.openWorkflowConcurrency,
        ),
        CODESEARCH_INDEXER_CONCURRENCY: String(
          props.sizeProfile.concurrency.codesearchIndexerConcurrency,
        ),
        SANDBOX_CHAT_IMAGE: chatSandboxImage,
        ...modelContainerConfig.environment,
        ...otelExportEnvironment(
          otelEndpoint,
          otelResourceAttributes,
          "openworkflow",
        ),
      },
      secrets: {
        AUTH_SECRET: ecs.Secret.fromSecretsManager(
          props.secrets.authSecret,
          "AUTH_SECRET",
        ),
        CODESEARCH_TOKEN_PRIVATE_KEY: ecs.Secret.fromSecretsManager(
          props.secrets.codesearchTokenPrivateKeySecret,
          "CODESEARCH_TOKEN_PRIVATE_KEY",
        ),
        DATABASE_URL: ecs.Secret.fromSecretsManager(
          props.secrets.runtimeDatabaseUrlSecret,
          "DATABASE_URL",
        ),
        // The worker writes the knowledge store (ADR-066 decision 9).
        CLICKHOUSE_URL: ecs.Secret.fromSecretsManager(
          props.secrets.clickhouseWriterUrlSecret,
          "CLICKHOUSE_URL",
        ),
        ...modelContainerConfig.secrets,
        ...props.secrets.connectorEnv,
        ...otelHeaderSecrets,
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "ctxpipe-worker" }),
      // ECS waits this long after SIGTERM before SIGKILL. The worker marks
      // its step attempts stopped in this time, and its supervisor kills the
      // worker after 25 seconds.
      stopTimeout: Duration.seconds(30),
    })
    if (props.sandboxHost) {
      addSandboxHostClient(
        backendTask,
        backendContainer,
        backendImage,
        props.sandboxHost,
      )
      addSandboxHostClient(
        workerTask,
        workerContainer,
        workerImage,
        props.sandboxHost,
      )
    }

    uiTask.addContainer("ui", {
      image: ecs.ContainerImage.fromRegistry(
        `ghcr.io/ctxpipe-ai/ui:${props.defaultImageTag}`,
      ),
      environment: {
        NODE_ENV: "production",
        PORT: "3002",
        VITE_PUBLIC_API_URL: appUrl,
        // The server render calls the backend directly. A call through the
        // load balancer gives Better Auth the UI task's address, so all
        // browsers share one rate limit bucket.
        AUTH_BASE_URL: "http://backend.ctxpipe.local:3000",
        // The telemetry relay reads the allowed browser origins from here.
        AUTH_ALLOWED_ORIGINS: appUrl,
        ...otelExportEnvironment(otelEndpoint, otelResourceAttributes, "ui"),
      },
      ...(otelHeadersSecret ? { secrets: otelHeaderSecrets } : {}),
      portMappings: [{ containerPort: 3002 }],
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "ctxpipe-ui" }),
    })

    // Root: the checkout sandbox changes the uid of each job (ADR-079,
    // decision 2).
    const codesearchContainer = codesearchTask.addContainer("codesearch", {
      image: ecs.ContainerImage.fromRegistry(
        `ghcr.io/ctxpipe-ai/codesearch:${props.defaultImageTag}`,
      ),
      environment: {
        NODE_ENV: "production",
        PORT: "3001",
        AUTH_TOKEN_AUDIENCE_CODESEARCH: "codesearch",
        ZOEKT_WEBSERVER_URL: "http://127.0.0.1:6070",
        CODESEARCH_INDEXER_CONCURRENCY: String(
          props.sizeProfile.concurrency.codesearchIndexerConcurrency,
        ),
        CODESEARCH_INDEX_PIPELINE_CONCURRENCY: String(
          props.sizeProfile.concurrency.codesearchIndexPipelineConcurrency,
        ),
        // A value of the deploy that no writer before it could know: the
        // layout reset trusts only a layout file that holds it (CTX-1898).
        CODESEARCH_DATA_TOKEN:
          props.dataPlane.codesearchAccessPoint.accessPointId,
        ...otelExportEnvironment(
          otelEndpoint,
          otelResourceAttributes,
          "codesearch",
        ),
      },
      secrets: {
        // Release 1 of the move to public keys: codesearch still accepts
        // the HS256 tokens of a backend task from before the move.
        AUTH_SECRET: ecs.Secret.fromSecretsManager(
          props.secrets.authSecret,
          "AUTH_SECRET",
        ),
        CODESEARCH_TOKEN_PUBLIC_KEYS: ecs.Secret.fromSecretsManager(
          props.secrets.codesearchTokenPublicKeysSecret,
          "CODESEARCH_TOKEN_PUBLIC_KEYS",
        ),
        DATABASE_URL: ecs.Secret.fromSecretsManager(
          props.secrets.runtimeDatabaseUrlSecret,
          "DATABASE_URL",
        ),
        ...otelHeaderSecrets,
      },
      portMappings: [{ containerPort: 3001 }],
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "ctxpipe-codesearch" }),
      linuxParameters: codesearchLinuxParameters(this),
    })
    codesearchContainer.addMountPoints({
      sourceVolume: "codesearch-data",
      containerPath: "/data",
      readOnly: false,
    })

    const migrateTask = new ecs.FargateTaskDefinition(this, "MigrateTask", {
      memoryLimitMiB: props.sizeProfile.tasks.migrate.memoryLimitMiB,
      cpu: props.sizeProfile.tasks.migrate.cpu,
    })
    migrateTask.addContainer("migrate", {
      image: ecs.ContainerImage.fromRegistry(
        `ghcr.io/ctxpipe-ai/backend:${props.defaultImageTag}`,
      ),
      command: ["bun", "run", "apps/backend/src/db/migrate.ts"],
      secrets: {
        AUTH_SECRET: ecs.Secret.fromSecretsManager(
          props.secrets.authSecret,
          "AUTH_SECRET",
        ),
        DATABASE_URL: ecs.Secret.fromSecretsManager(
          props.secrets.databaseUrlSecret,
          "DATABASE_URL",
        ),
        DATABASE_APP_PASSWORD: ecs.Secret.fromSecretsManager(
          props.secrets.appDatabaseCredentialsSecret,
          "password",
        ),
        // The admin user. Migrate makes the reader and writer users with
        // these passwords.
        CLICKHOUSE_URL: ecs.Secret.fromSecretsManager(
          props.secrets.clickhouseAdminUrlSecret,
          "CLICKHOUSE_URL",
        ),
        CLICKHOUSE_READER_PASSWORD: ecs.Secret.fromSecretsManager(
          props.knowledgeStore.reader.credentialsSecret,
          "password",
        ),
        CLICKHOUSE_WRITER_PASSWORD: ecs.Secret.fromSecretsManager(
          props.knowledgeStore.writer.credentialsSecret,
          "password",
        ),
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "ctxpipe-migrate" }),
    })

    this.grantTaskSecrets(backendTask, [
      props.secrets.authSecret,
      props.secrets.codesearchTokenPrivateKeySecret,
      props.secrets.runtimeDatabaseUrlSecret,
      props.secrets.clickhouseReaderUrlSecret,
      props.secrets.modelProviderSecret,
      props.secrets.decisionModelSecret,
      props.secrets.connectorSecret,
      otelHeadersSecret,
    ])
    this.grantTaskSecrets(workerTask, [
      props.secrets.authSecret,
      props.secrets.codesearchTokenPrivateKeySecret,
      props.secrets.runtimeDatabaseUrlSecret,
      props.secrets.clickhouseWriterUrlSecret,
      props.secrets.modelProviderSecret,
      props.secrets.decisionModelSecret,
      props.secrets.connectorSecret,
      otelHeadersSecret,
    ])
    this.grantTaskSecrets(codesearchTask, [
      props.secrets.authSecret,
      props.secrets.codesearchTokenPublicKeysSecret,
      props.secrets.runtimeDatabaseUrlSecret,
      otelHeadersSecret,
    ])
    this.grantTaskSecrets(uiTask, [otelHeadersSecret])
    this.grantTaskSecrets(migrateTask, [
      props.secrets.authSecret,
      props.secrets.databaseUrlSecret,
      props.secrets.appDatabaseCredentialsSecret,
      props.secrets.clickhouseAdminUrlSecret,
      props.knowledgeStore.reader.credentialsSecret,
      props.knowledgeStore.writer.credentialsSecret,
    ])

    this.resources = {
      backendTask,
      workerTask,
      uiTask,
      codesearchTask,
      migrateTask,
    }
  }

  private grantTaskSecrets(
    task: ecs.FargateTaskDefinition,
    secrets: Array<secretsmanager.ISecret | undefined>,
  ): void {
    const principals = [task.taskRole, task.executionRole].filter(
      (role): role is iam.IRole => role !== undefined,
    )
    for (const secret of secrets) {
      if (!secret) {
        continue
      }
      for (const principal of principals) {
        secret.grantRead(principal)
      }
    }
  }
}

/**
 * The codesearch container keeps only the capabilities that the checkout
 * sandbox and its broker need (ADR-079, decision 2): SETUID, SETGID, CHOWN,
 * FOWNER, KILL and SETPCAP. Fargate adds no capability but `SYS_PTRACE`, so
 * the task drops each other capability of the default set by name.
 */
function codesearchLinuxParameters(scope: Construct): ecs.LinuxParameters {
  const parameters = new ecs.LinuxParameters(scope, "CodesearchLinuxParameters")
  parameters.dropCapabilities(
    ecs.Capability.AUDIT_WRITE,
    ecs.Capability.DAC_OVERRIDE,
    ecs.Capability.FSETID,
    ecs.Capability.MKNOD,
    ecs.Capability.NET_BIND_SERVICE,
    ecs.Capability.NET_RAW,
    ecs.Capability.SETFCAP,
    ecs.Capability.SYS_CHROOT,
    // Fargate can add SYS_PTRACE to a task: drop it too.
    ecs.Capability.SYS_PTRACE,
  )
  return parameters
}
