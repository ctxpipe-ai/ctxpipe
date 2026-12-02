import * as ecs from "aws-cdk-lib/aws-ecs"
import { Construct } from "constructs"

import type { ServiceResources, ServicesConstructProps } from "./contracts"

const MIN_HEALTHY_PERCENT = 100

export class ServicesConstruct extends Construct {
  public readonly resources: ServiceResources

  public constructor(
    scope: Construct,
    id: string,
    props: ServicesConstructProps,
  ) {
    super(scope, id)

    const backendService = new ecs.FargateService(this, "BackendService", {
      cluster: props.networking.cluster,
      taskDefinition: props.tasks.backendTask,
      desiredCount: props.sizeProfile.services.backendDesiredCount,
      minHealthyPercent: MIN_HEALTHY_PERCENT,
      circuitBreaker: {
        rollback: true,
      },
      assignPublicIp: false,
      securityGroups: [
        props.networking.appSecurityGroup,
        props.knowledgeStore.clientSecurityGroup,
        ...(props.sandboxHost ? [props.sandboxHost.backendSecurityGroup] : []),
      ],
      cloudMapOptions: {
        name: "backend",
      },
      vpcSubnets: props.networking.privateSubnets,
    })

    const workerService = new ecs.FargateService(this, "WorkerService", {
      cluster: props.networking.cluster,
      taskDefinition: props.tasks.workerTask,
      desiredCount: props.sizeProfile.services.workerDesiredCount,
      minHealthyPercent: MIN_HEALTHY_PERCENT,
      circuitBreaker: {
        rollback: true,
      },
      assignPublicIp: false,
      securityGroups: [
        props.networking.appSecurityGroup,
        props.knowledgeStore.clientSecurityGroup,
        ...(props.sandboxHost ? [props.sandboxHost.workerSecurityGroup] : []),
      ],
      cloudMapOptions: {
        name: "worker",
      },
      vpcSubnets: props.networking.privateSubnets,
    })

    const uiService = new ecs.FargateService(this, "UiService", {
      cluster: props.networking.cluster,
      taskDefinition: props.tasks.uiTask,
      desiredCount: props.sizeProfile.services.uiDesiredCount,
      minHealthyPercent: MIN_HEALTHY_PERCENT,
      circuitBreaker: {
        rollback: true,
      },
      assignPublicIp: false,
      securityGroups: [props.networking.appSecurityGroup],
      cloudMapOptions: {
        name: "ui",
      },
      vpcSubnets: props.networking.privateSubnets,
    })

    const codesearchService = new ecs.FargateService(
      this,
      "CodesearchService",
      {
        cluster: props.networking.cluster,
        taskDefinition: props.tasks.codesearchTask,
        desiredCount: props.sizeProfile.services.codesearchDesiredCount,
        minHealthyPercent: MIN_HEALTHY_PERCENT,
        circuitBreaker: {
          rollback: true,
        },
        assignPublicIp: false,
        securityGroups: [props.networking.appSecurityGroup],
        cloudMapOptions: {
          name: "codesearch",
        },
        vpcSubnets: props.networking.privateSubnets,
      },
    )

    // codesearch starts before the backend and the worker, so that it
    // accepts the tokens of their new key.
    backendService.node.addDependency(codesearchService)
    workerService.node.addDependency(codesearchService)

    if (props.migrateDependency) {
      backendService.node.addDependency(props.migrateDependency)
      workerService.node.addDependency(props.migrateDependency)
      uiService.node.addDependency(props.migrateDependency)
      codesearchService.node.addDependency(props.migrateDependency)
    }

    // The host signals CloudFormation once its TLS secret and chat image exist;
    // tasks read that secret at start.
    if (props.sandboxHost) {
      backendService.node.addDependency(props.sandboxHost.autoScalingGroup)
      workerService.node.addDependency(props.sandboxHost.autoScalingGroup)
    }

    if (props.codesearchEfsMountDependency) {
      codesearchService.node.addDependency(props.codesearchEfsMountDependency)
    }

    this.resources = {
      backendService,
      workerService,
      uiService,
      codesearchService,
    }
  }
}
