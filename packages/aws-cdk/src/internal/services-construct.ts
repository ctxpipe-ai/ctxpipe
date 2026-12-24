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
        props.agentVault.clientSecurityGroup,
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
        props.agentVault.clientSecurityGroup,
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
        // A deploy stops the old task before it starts the new one. The
        // jobs of a task run as job uids on the shared volume, and the next
        // task frees those uids and gives their files back to root, so no
        // job of the old task may still run (ADR-079). ECS can start the new
        // task while the old one still stops: it waits for the volume lock,
        // which the old codesearch holds until it has ended its jobs and
        // exits. Codesearch is down for a short time at each deploy.
        minHealthyPercent: 0,
        maxHealthyPercent: 100,
        // ECS refuses AZ rebalancing when maxHealthyPercent is 100 or less.
        availabilityZoneRebalancing: ecs.AvailabilityZoneRebalancing.DISABLED,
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

    // The brokers start the agent tasks. At a delete of the stack they go
    // first, so that no broker starts a task after the cleanup.
    for (const broker of [backendService, workerService])
      broker.node.addDependency(
        props.agentVault.service,
        // It waits for the isolation of the agent subnet, so no agent task
        // starts before that.
        props.agentTasks.cleanup,
      )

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
