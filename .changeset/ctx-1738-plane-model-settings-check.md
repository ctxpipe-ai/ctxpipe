---
"@ctxpipe/aws-cdk": major
---

feature!: **Models:** The knowledge plane has a decision model setting: `decisionModel` on AWS CDK, and the `DECISION_MODEL_*` settings on Docker Compose. Set it for each `bedrock` install, and for each `openai-like` install whose `baseUrl` is not on OpenRouter. If the `baseUrl` is on OpenRouter, no decision model is set, and you set `MODEL_PROVIDER_ALLOWLIST`, the list must hold `typesafe`. `cdk synth` fails when the model settings cannot serve the knowledge plane, and the message names the props to change (see [Decision model](https://docs.ctxpipe.ai/docs/self-hosting/models#decision-model)).
