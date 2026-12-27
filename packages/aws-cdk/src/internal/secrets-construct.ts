import * as cdk from "aws-cdk-lib"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as lambda from "aws-cdk-lib/aws-lambda"
import type * as route53 from "aws-cdk-lib/aws-route53"
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager"
import * as ses from "aws-cdk-lib/aws-ses"
import * as cr from "aws-cdk-lib/custom-resources"
import { Construct } from "constructs"

import type {
  ClickHouseUser,
  SecretsConstructProps,
  SecretsResources,
} from "./contracts"

export class SecretsConstruct extends Construct {
  public readonly resources: SecretsResources

  public constructor(
    scope: Construct,
    id: string,
    props: SecretsConstructProps,
  ) {
    super(scope, id)

    const authSecret = new secretsmanager.Secret(this, "AuthSecret", {
      generateSecretString: {
        secretStringTemplate: "{}",
        generateStringKey: "AUTH_SECRET",
        passwordLength: 64,
      },
    })

    // The Ed25519 key pair of the codesearch tokens. The backend and the worker
    // sign with the private key. codesearch reads only the public keys, so a
    // process that reads its env cannot sign a token. A deploy makes the pair
    // once and keeps it.
    const codesearchTokenPrivateKeySecret = new secretsmanager.Secret(
      this,
      "CodesearchTokenPrivateKeySecret",
      {
        description:
          "Ed25519 private key that signs the codesearch tokens (written at deploy time)",
      },
    )
    const codesearchTokenPublicKeysSecret = new secretsmanager.Secret(
      this,
      "CodesearchTokenPublicKeysSecret",
      {
        description:
          "Ed25519 public keys that verify the codesearch tokens (written at deploy time)",
      },
    )
    const codesearchTokenKeysFunction = new lambda.Function(
      this,
      "CodesearchTokenKeysFunction",
      {
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: "index.handler",
        timeout: cdk.Duration.seconds(30),
        code: lambda.Code.fromInline(`
          const { generateKeyPairSync } = require("node:crypto");
          const {
            SecretsManagerClient,
            PutSecretValueCommand,
          } = require("@aws-sdk/client-secrets-manager");

          exports.handler = async (event) => {
            const physicalId =
              event.RequestType === "Create"
                ? "codesearch-token-keys"
                : event.PhysicalResourceId;
            // CloudFormation sends Create once for each resource, so a deploy
            // keeps the pair. The secrets start with a value that CDK
            // generates; the pair replaces it before any task reads it.
            if (event.RequestType !== "Create") {
              return { PhysicalResourceId: physicalId };
            }
            const properties = event.ResourceProperties;
            const client = new SecretsManagerClient({});
            // The public keys first: when the private key exists, codesearch
            // can verify its tokens.
            const { privateKey, publicKey } = generateKeyPairSync("ed25519");
            await client.send(
              new PutSecretValueCommand({
                SecretId: properties.PublicKeysSecretArn,
                SecretString: JSON.stringify({
                  CODESEARCH_TOKEN_PUBLIC_KEYS: publicKey.export({
                    format: "pem",
                    type: "spki",
                  }),
                }),
              }),
            );
            await client.send(
              new PutSecretValueCommand({
                SecretId: properties.PrivateKeySecretArn,
                SecretString: JSON.stringify({
                  CODESEARCH_TOKEN_PRIVATE_KEY: privateKey.export({
                    format: "pem",
                    type: "pkcs8",
                  }),
                }),
              }),
            );
            return { PhysicalResourceId: physicalId };
          };
        `),
      },
    )
    codesearchTokenPrivateKeySecret.grantWrite(codesearchTokenKeysFunction)
    codesearchTokenPublicKeysSecret.grantWrite(codesearchTokenKeysFunction)
    const codesearchTokenKeysWriter = new cdk.CustomResource(
      this,
      "CodesearchTokenKeysWriter",
      {
        serviceToken: new cr.Provider(this, "CodesearchTokenKeysProvider", {
          onEventHandler: codesearchTokenKeysFunction,
        }).serviceToken,
        properties: {
          PrivateKeySecretArn: codesearchTokenPrivateKeySecret.secretArn,
          PublicKeysSecretArn: codesearchTokenPublicKeysSecret.secretArn,
        },
      },
    )

    // The main-era secret keeps the owner URL. Task definitions from before
    // the app role read it, so an ECS circuit breaker or a CloudFormation
    // rollback starts them on a URL that sees every row.
    const databaseUrlSecret = new secretsmanager.Secret(
      this,
      "DatabaseUrlSecret",
      {
        description:
          "PostgreSQL connection URL for ctxpipe migrate (Aurora owner ctxpipe, populated at deploy time)",
      },
    )

    const runtimeDatabaseUrlSecret = new secretsmanager.Secret(
      this,
      "RuntimeDatabaseUrlSecret",
      {
        description:
          "PostgreSQL connection URL for ctxpipe runtime services (ctxpipe_app, populated after migrate)",
      },
    )

    const appDatabaseCredentialsSecret = new secretsmanager.Secret(
      this,
      "AppDatabaseCredentialsSecret",
      {
        generateSecretString: {
          secretStringTemplate: JSON.stringify({ username: "ctxpipe_app" }),
          generateStringKey: "password",
          excludePunctuation: true,
          passwordLength: 32,
        },
      },
    )

    // Writes a connection URL from a generated password: the Postgres
    // DATABASE_URL secrets and the ClickHouse CLICKHOUSE_URL secrets.
    const databaseUrlWriterFunction = new lambda.Function(
      this,
      "DatabaseUrlWriterFunction",
      {
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: "index.handler",
        timeout: cdk.Duration.seconds(30),
        code: lambda.Code.fromInline(`
          const {
            SecretsManagerClient,
            GetSecretValueCommand,
            PutSecretValueCommand,
          } = require("@aws-sdk/client-secrets-manager");

          exports.handler = async (event) => {
            const properties = event.ResourceProperties;
            // Create picks the stable id. Update and Delete must echo the id CloudFormation
            // holds, or the provider framework rejects the change (a cancelled create has a
            // generated id, so a fixed id on Delete breaks the rollback).
            const physicalId =
              event.RequestType === "Create"
                ? properties.WriterPhysicalId
                : event.PhysicalResourceId;
            if (event.RequestType === "Delete") {
              return { PhysicalResourceId: physicalId };
            }

            const client = new SecretsManagerClient({});
            const credentialsResponse = await client.send(
              new GetSecretValueCommand({
                SecretId: properties.DbCredentialsSecretArn,
              }),
            );
            const credentials = JSON.parse(credentialsResponse.SecretString || "{}");
            const password = credentials.password;
            if (!password) {
              throw new Error("Database credentials secret missing password");
            }

            const username = properties.Username;
            if (!username) {
              throw new Error("Database URL writer missing Username");
            }

            // Postgres by default; the ClickHouse URLs give their own scheme and key.
            const databaseUrl =
              (properties.Scheme || "postgresql") +
              "://" +
              encodeURIComponent(username) +
              ":" +
              encodeURIComponent(password) +
              "@" +
              properties.DbHost +
              ":" +
              properties.DbPort +
              "/" +
              properties.DatabaseName;

            await client.send(
              new PutSecretValueCommand({
                SecretId: properties.DatabaseUrlSecretArn,
                SecretString: JSON.stringify({
                  [properties.UrlKey || "DATABASE_URL"]: databaseUrl,
                }),
              }),
            );

            return {
              PhysicalResourceId: physicalId,
              Data: { Written: "true", Username: username },
            };
          };
        `),
      },
    )

    props.dataPlane.dbCredentialsSecret.grantRead(databaseUrlWriterFunction)
    appDatabaseCredentialsSecret.grantRead(databaseUrlWriterFunction)
    databaseUrlSecret.grantWrite(databaseUrlWriterFunction)
    runtimeDatabaseUrlSecret.grantWrite(databaseUrlWriterFunction)

    const databaseUrlWriterProvider = new cr.Provider(
      this,
      "DatabaseUrlWriterProvider",
      {
        onEventHandler: databaseUrlWriterFunction,
      },
    )

    const dbHost = props.dataPlane.dbCluster.clusterEndpoint.hostname
    const dbPort = cdk.Token.asString(
      props.dataPlane.dbCluster.clusterEndpoint.port,
    )

    const databaseUrlWriter = new cdk.CustomResource(
      this,
      "DatabaseUrlWriter",
      {
        serviceToken: databaseUrlWriterProvider.serviceToken,
        properties: {
          WriterPhysicalId: "database-url-writer",
          Username: "ctxpipe",
          DbCredentialsSecretArn: props.dataPlane.dbCredentialsSecret.secretArn,
          DatabaseUrlSecretArn: databaseUrlSecret.secretArn,
          DbHost: dbHost,
          DbPort: dbPort,
          DatabaseName: props.databaseName,
        },
      },
    )
    databaseUrlWriter.node.addDependency(props.dataPlane.dbCredentialsSecret)
    databaseUrlWriter.node.addDependency(props.dataPlane.dbCluster)
    databaseUrlWriter.node.addDependency(databaseUrlSecret)

    const runtimeDatabaseUrlWriter = new cdk.CustomResource(
      this,
      "RuntimeDatabaseUrlWriter",
      {
        serviceToken: databaseUrlWriterProvider.serviceToken,
        properties: {
          WriterPhysicalId: "runtime-database-url-writer",
          Username: "ctxpipe_app",
          DbCredentialsSecretArn: appDatabaseCredentialsSecret.secretArn,
          DatabaseUrlSecretArn: runtimeDatabaseUrlSecret.secretArn,
          DbHost: dbHost,
          DbPort: dbPort,
          DatabaseName: props.databaseName,
        },
      },
    )
    runtimeDatabaseUrlWriter.node.addDependency(appDatabaseCredentialsSecret)
    runtimeDatabaseUrlWriter.node.addDependency(props.dataPlane.dbCluster)
    runtimeDatabaseUrlWriter.node.addDependency(runtimeDatabaseUrlSecret)

    // CLICKHOUSE_URL of each ClickHouse user (ADR-066 decision 9). ECS gives
    // a task a key of a secret, not a URL built from one.
    // The Postgres URL writer writes these too: `Scheme` and `UrlKey` select
    // the URL, and its `Db*` property names stay, so that a deployed
    // Postgres writer does not update.
    const knowledgeStore = props.knowledgeStore
    const clickhouseUrl = (id: string, user: ClickHouseUser) => {
      const { username, credentialsSecret: credentials } = user
      const secret = new secretsmanager.Secret(this, `${id}Secret`, {
        description: `ClickHouse URL of ${username} (populated at deploy time)`,
      })
      credentials.grantRead(databaseUrlWriterFunction)
      secret.grantWrite(databaseUrlWriterFunction)
      const writer = new cdk.CustomResource(this, `${id}Writer`, {
        serviceToken: databaseUrlWriterProvider.serviceToken,
        properties: {
          WriterPhysicalId: `${username}-clickhouse-url-writer`,
          Scheme: "http",
          UrlKey: "CLICKHOUSE_URL",
          Username: username,
          DbCredentialsSecretArn: credentials.secretArn,
          DatabaseUrlSecretArn: secret.secretArn,
          DbHost: knowledgeStore.host,
          DbPort: String(knowledgeStore.port),
          DatabaseName: knowledgeStore.database,
        },
      })
      writer.node.addDependency(credentials)
      writer.node.addDependency(secret)
      return { secret, writer }
    }
    const clickhouseAdminUrl = clickhouseUrl(
      "ClickhouseAdminUrl",
      knowledgeStore.admin,
    )
    const clickhouseReaderUrl = clickhouseUrl(
      "ClickhouseReaderUrl",
      knowledgeStore.reader,
    )
    const clickhouseWriterUrl = clickhouseUrl(
      "ClickhouseWriterUrl",
      knowledgeStore.writer,
    )

    const modelProviderSecret = props.modelProviderApiKey
      ? new secretsmanager.Secret(this, "ModelProviderSecret", {
          secretObjectValue: {
            API_KEY: props.modelProviderApiKey,
          },
        })
      : undefined

    const decisionModelSecret = props.decisionModel
      ? new secretsmanager.Secret(this, "DecisionModelSecret", {
          secretObjectValue: {
            API_KEY: props.decisionModel.apiKey,
          },
        })
      : undefined

    // The SES domain identity. With a hosted zone that holds the domain, the
    // identity writes its DKIM records in the zone, under the logical ids of
    // 3.x. Else the output `DnsRecords` gives them. `Identity.publicHostedZone`
    // would take the zone name as the domain, so the identity takes both here.
    const { domain, hostedZone } = props.email
    const sesIdentity = new ses.EmailIdentity(this, "SesIdentity", {
      identity: {
        value: domain,
        // The hosted zone passed to CtxPipe is expected to be public.
        hostedZone: hostedZone as route53.IPublicHostedZone | undefined,
      },
    })

    const connectorSecret = props.connectorSecrets
      ? new secretsmanager.Secret(this, "ConnectorSecret", {
          secretObjectValue: {
            ...(props.connectorSecrets.githubAppId
              ? { GITHUB_APP_ID: props.connectorSecrets.githubAppId }
              : {}),
            ...(props.connectorSecrets.githubPrivateKey
              ? { GITHUB_PRIVATE_KEY: props.connectorSecrets.githubPrivateKey }
              : {}),
            ...(props.connectorSecrets.githubWebhookSecret
              ? {
                  GITHUB_WEBHOOK_SECRET:
                    props.connectorSecrets.githubWebhookSecret,
                }
              : {}),
            ...(props.connectorSecrets.githubClientId
              ? { GITHUB_CLIENT_ID: props.connectorSecrets.githubClientId }
              : {}),
            ...(props.connectorSecrets.githubClientSecret
              ? {
                  GITHUB_CLIENT_SECRET:
                    props.connectorSecrets.githubClientSecret,
                }
              : {}),
            ...(props.connectorSecrets.atlassianClientId
              ? {
                  ATLASSIAN_CLIENT_ID: props.connectorSecrets.atlassianClientId,
                }
              : {}),
            ...(props.connectorSecrets.atlassianClientSecret
              ? {
                  ATLASSIAN_CLIENT_SECRET:
                    props.connectorSecrets.atlassianClientSecret,
                }
              : {}),
            ...(props.connectorSecrets.slackClientId
              ? { SLACK_CLIENT_ID: props.connectorSecrets.slackClientId }
              : {}),
            ...(props.connectorSecrets.slackClientSecret
              ? {
                  SLACK_CLIENT_SECRET: props.connectorSecrets.slackClientSecret,
                }
              : {}),
            ...(props.connectorSecrets.slackSigningSecret
              ? {
                  SLACK_SIGNING_SECRET:
                    props.connectorSecrets.slackSigningSecret,
                }
              : {}),
            ...(props.connectorSecrets.linearClientId
              ? { LINEAR_CLIENT_ID: props.connectorSecrets.linearClientId }
              : {}),
            ...(props.connectorSecrets.linearClientSecret
              ? {
                  LINEAR_CLIENT_SECRET:
                    props.connectorSecrets.linearClientSecret,
                }
              : {}),
            ...(props.connectorSecrets.linearRedirectUri
              ? {
                  LINEAR_REDIRECT_URI: props.connectorSecrets.linearRedirectUri,
                }
              : {}),
            ...(props.connectorSecrets.linearWebhookSecret
              ? {
                  LINEAR_WEBHOOK_SECRET:
                    props.connectorSecrets.linearWebhookSecret,
                }
              : {}),
            ...(props.connectorSecrets.notionClientId
              ? { NOTION_CLIENT_ID: props.connectorSecrets.notionClientId }
              : {}),
            ...(props.connectorSecrets.notionClientSecret
              ? {
                  NOTION_CLIENT_SECRET:
                    props.connectorSecrets.notionClientSecret,
                }
              : {}),
            ...(props.connectorSecrets.notionWebhookSecret
              ? {
                  NOTION_WEBHOOK_SECRET:
                    props.connectorSecrets.notionWebhookSecret,
                }
              : {}),
            ...(props.connectorSecrets.pagerdutyClientId
              ? {
                  PAGERDUTY_CLIENT_ID: props.connectorSecrets.pagerdutyClientId,
                }
              : {}),
            ...(props.connectorSecrets.pagerdutyClientSecret
              ? {
                  PAGERDUTY_CLIENT_SECRET:
                    props.connectorSecrets.pagerdutyClientSecret,
                }
              : {}),
            ...(props.connectorSecrets.pagerdutyRedirectUri
              ? {
                  PAGERDUTY_REDIRECT_URI:
                    props.connectorSecrets.pagerdutyRedirectUri,
                }
              : {}),
            ...(props.connectorSecrets.googleDriveClientId
              ? {
                  GOOGLE_DRIVE_CLIENT_ID:
                    props.connectorSecrets.googleDriveClientId,
                }
              : {}),
            ...(props.connectorSecrets.googleDriveClientSecret
              ? {
                  GOOGLE_DRIVE_CLIENT_SECRET:
                    props.connectorSecrets.googleDriveClientSecret,
                }
              : {}),
            ...(props.connectorSecrets.googleDrivePickerApiKey
              ? {
                  GOOGLE_DRIVE_PICKER_API_KEY:
                    props.connectorSecrets.googleDrivePickerApiKey,
                }
              : {}),
            ...(props.connectorSecrets.microsoftEntraClientId
              ? {
                  MICROSOFT_ENTRA_CLIENT_ID:
                    props.connectorSecrets.microsoftEntraClientId,
                }
              : {}),
            ...(props.connectorSecrets.microsoftEntraClientSecret
              ? {
                  MICROSOFT_ENTRA_CLIENT_SECRET:
                    props.connectorSecrets.microsoftEntraClientSecret,
                }
              : {}),
            ...(props.connectorSecrets.microsoftEntraTenantId
              ? {
                  MICROSOFT_ENTRA_TENANT_ID:
                    props.connectorSecrets.microsoftEntraTenantId,
                }
              : {}),
            ...(props.connectorSecrets.microsoftTeamsBotTenantId
              ? {
                  MICROSOFT_TEAMS_BOT_TENANT_ID:
                    props.connectorSecrets.microsoftTeamsBotTenantId,
                }
              : {}),
          },
        })
      : undefined

    const connectorEnv: Record<string, ecs.Secret> = {}
    if (connectorSecret) {
      if (props.connectorSecrets?.githubAppId) {
        connectorEnv.GITHUB_APP_ID = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "GITHUB_APP_ID",
        )
      }
      if (props.connectorSecrets?.githubPrivateKey) {
        connectorEnv.GITHUB_PRIVATE_KEY = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "GITHUB_PRIVATE_KEY",
        )
      }
      if (props.connectorSecrets?.githubWebhookSecret) {
        connectorEnv.GITHUB_WEBHOOK_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "GITHUB_WEBHOOK_SECRET",
        )
      }
      if (props.connectorSecrets?.githubClientId) {
        connectorEnv.GITHUB_CLIENT_ID = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "GITHUB_CLIENT_ID",
        )
      }
      if (props.connectorSecrets?.githubClientSecret) {
        connectorEnv.GITHUB_CLIENT_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "GITHUB_CLIENT_SECRET",
        )
      }
      if (props.connectorSecrets?.atlassianClientId) {
        connectorEnv.ATLASSIAN_CLIENT_ID = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "ATLASSIAN_CLIENT_ID",
        )
      }
      if (props.connectorSecrets?.atlassianClientSecret) {
        connectorEnv.ATLASSIAN_CLIENT_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "ATLASSIAN_CLIENT_SECRET",
        )
      }
      if (props.connectorSecrets?.slackClientId) {
        connectorEnv.SLACK_CLIENT_ID = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "SLACK_CLIENT_ID",
        )
      }
      if (props.connectorSecrets?.slackClientSecret) {
        connectorEnv.SLACK_CLIENT_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "SLACK_CLIENT_SECRET",
        )
      }
      if (props.connectorSecrets?.slackSigningSecret) {
        connectorEnv.SLACK_SIGNING_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "SLACK_SIGNING_SECRET",
        )
      }
      if (props.connectorSecrets?.linearClientId) {
        connectorEnv.LINEAR_CLIENT_ID = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "LINEAR_CLIENT_ID",
        )
      }
      if (props.connectorSecrets?.linearClientSecret) {
        connectorEnv.LINEAR_CLIENT_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "LINEAR_CLIENT_SECRET",
        )
      }
      if (props.connectorSecrets?.linearRedirectUri) {
        connectorEnv.LINEAR_REDIRECT_URI = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "LINEAR_REDIRECT_URI",
        )
      }
      if (props.connectorSecrets?.linearWebhookSecret) {
        connectorEnv.LINEAR_WEBHOOK_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "LINEAR_WEBHOOK_SECRET",
        )
      }
      if (props.connectorSecrets?.notionClientId) {
        connectorEnv.NOTION_CLIENT_ID = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "NOTION_CLIENT_ID",
        )
      }
      if (props.connectorSecrets?.notionClientSecret) {
        connectorEnv.NOTION_CLIENT_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "NOTION_CLIENT_SECRET",
        )
      }
      if (props.connectorSecrets?.notionWebhookSecret) {
        connectorEnv.NOTION_WEBHOOK_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "NOTION_WEBHOOK_SECRET",
        )
      }
      if (props.connectorSecrets?.pagerdutyClientId) {
        connectorEnv.PAGERDUTY_CLIENT_ID = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "PAGERDUTY_CLIENT_ID",
        )
      }
      if (props.connectorSecrets?.pagerdutyClientSecret) {
        connectorEnv.PAGERDUTY_CLIENT_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "PAGERDUTY_CLIENT_SECRET",
        )
      }
      if (props.connectorSecrets?.pagerdutyRedirectUri) {
        connectorEnv.PAGERDUTY_REDIRECT_URI = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "PAGERDUTY_REDIRECT_URI",
        )
      }
      if (props.connectorSecrets?.googleDriveClientId) {
        connectorEnv.GOOGLE_DRIVE_CLIENT_ID = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "GOOGLE_DRIVE_CLIENT_ID",
        )
      }
      if (props.connectorSecrets?.googleDriveClientSecret) {
        connectorEnv.GOOGLE_DRIVE_CLIENT_SECRET = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "GOOGLE_DRIVE_CLIENT_SECRET",
        )
      }
      if (props.connectorSecrets?.googleDrivePickerApiKey) {
        connectorEnv.GOOGLE_DRIVE_PICKER_API_KEY =
          ecs.Secret.fromSecretsManager(
            connectorSecret,
            "GOOGLE_DRIVE_PICKER_API_KEY",
          )
      }
      if (props.connectorSecrets?.microsoftEntraClientId) {
        connectorEnv.MICROSOFT_ENTRA_CLIENT_ID = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "MICROSOFT_ENTRA_CLIENT_ID",
        )
      }
      if (props.connectorSecrets?.microsoftEntraClientSecret) {
        connectorEnv.MICROSOFT_ENTRA_CLIENT_SECRET =
          ecs.Secret.fromSecretsManager(
            connectorSecret,
            "MICROSOFT_ENTRA_CLIENT_SECRET",
          )
      }
      if (props.connectorSecrets?.microsoftEntraTenantId) {
        connectorEnv.MICROSOFT_ENTRA_TENANT_ID = ecs.Secret.fromSecretsManager(
          connectorSecret,
          "MICROSOFT_ENTRA_TENANT_ID",
        )
      }
      if (props.connectorSecrets?.microsoftTeamsBotTenantId) {
        connectorEnv.MICROSOFT_TEAMS_BOT_TENANT_ID =
          ecs.Secret.fromSecretsManager(
            connectorSecret,
            "MICROSOFT_TEAMS_BOT_TENANT_ID",
          )
      }
    }

    this.resources = {
      authSecret,
      codesearchTokenPrivateKeySecret,
      codesearchTokenPublicKeysSecret,
      codesearchTokenKeysWriter,
      databaseUrlSecret,
      runtimeDatabaseUrlSecret,
      appDatabaseCredentialsSecret,
      databaseUrlWriter,
      runtimeDatabaseUrlWriter,
      modelProviderSecret,
      decisionModelSecret,
      externalDkimRecords: hostedZone
        ? []
        : sesIdentity.dkimRecords.map(({ name, value }) => ({
            name,
            type: "CNAME",
            value,
          })),
      connectorSecret,
      connectorEnv,
      clickhouseAdminUrlSecret: clickhouseAdminUrl.secret,
      clickhouseReaderUrlSecret: clickhouseReaderUrl.secret,
      clickhouseWriterUrlSecret: clickhouseWriterUrl.secret,
      clickhouseUrlWriters: [
        clickhouseAdminUrl.writer,
        clickhouseReaderUrl.writer,
        clickhouseWriterUrl.writer,
      ],
    }
  }
}
