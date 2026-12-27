/**
 * The name of the ECS cluster of the services of a stack, or undefined when
 * the stack has no service. The stack has a second cluster, which holds only
 * the agent tasks. The ARN of a service is arn:…:service/<cluster>/<service>.
 */
export function serviceCluster(
  serviceArns: readonly string[],
): string | undefined {
  return serviceArns[0]?.split("/")[1]
}
