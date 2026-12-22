/**
 * Who runs this ctxpipe: true when a customer runs it, and false on hosted.
 * It decides the product rules (plain git URLs, chat without a GitHub
 * connection, the hosts that a chat reaches), and not where the sandboxes
 * run: `isHostedProvider` answers that.
 *
 * Docker sandboxes are always self-host. Nitro sandboxes run on hosted and in
 * the stack of a customer, so there the deployment sets `CTXPIPE_SELF_HOST`
 * to exactly `true`. Each other value (also with a space around it), or no
 * value, gives the strict rules of hosted. Spaces around the provider are
 * removed, as `lockedSandboxProvider` does.
 */
export function isSelfHost(env: Record<string, string | undefined>): boolean {
  const provider = env.SANDBOX_PROVIDER?.trim()
  return (
    provider === "docker" ||
    (provider === "nitro" && env.CTXPIPE_SELF_HOST === "true")
  )
}
