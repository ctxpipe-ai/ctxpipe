import * as cdk from "aws-cdk-lib"
import { Construct } from "constructs"

import type { OutputsConstructProps } from "./contracts"

export class OutputsConstruct extends Construct {
  public constructor(
    scope: Construct,
    id: string,
    props: OutputsConstructProps,
  ) {
    super(scope, id)

    new cdk.CfnOutput(this, "AppUrl", {
      value: props.appUrl,
    })
    new cdk.CfnOutput(this, "AlbDnsName", {
      value: props.albDnsName,
    })
    new cdk.CfnOutput(this, "DatabaseUrlSecretArn", {
      value: props.databaseUrlSecretArn,
    })
    if (props.modelProviderSecretArn) {
      new cdk.CfnOutput(this, "ModelProviderSecretArn", {
        value: props.modelProviderSecretArn,
      })
    }
    if (props.dnsRecords.length) {
      new cdk.CfnOutput(this, "DnsRecords", {
        description:
          "The DNS records that the DNS admin of the domain writes: a JSON list of { name, type, value }",
        value: cdk.Stack.of(this).toJsonString(props.dnsRecords),
      })
    }

    if (props.connectorSecretArn) {
      new cdk.CfnOutput(this, "ConnectorSecretArn", {
        value: props.connectorSecretArn,
      })
    }
    if (props.sandboxHostAutoScalingGroupName) {
      new cdk.CfnOutput(this, "SandboxHostAutoScalingGroupName", {
        description:
          "Chat sandbox host; open a Session Manager shell on its instance for checks",
        value: props.sandboxHostAutoScalingGroupName,
      })
    }
    new cdk.CfnOutput(this, "KnowledgeStoreAutoScalingGroupName", {
      description:
        "ClickHouse knowledge store host; open a Session Manager shell on its instance for checks",
      value: props.knowledgeStoreAutoScalingGroupName,
    })
  }
}
