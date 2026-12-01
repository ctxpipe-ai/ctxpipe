---
"@ctxpipe/aws-cdk": major
---

feature!: `cdk synth` now fails when the model settings cannot serve the knowledge plane, and the message names the props to change. Before, such a stack deployed with no error, but no Workspace became ready. Breaking: a `bedrock` `modelProvider`, or an `openai-like` one whose `baseUrl` is not on OpenRouter, must now set `decisionModel`. The new `modelProvider.providerAllowlist` of an `openai-like` provider on OpenRouter sets `MODEL_PROVIDER_ALLOWLIST`: the OpenRouter providers that each model call may go to. With the default decision model (Jev), the list must hold `typesafe`.
