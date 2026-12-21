---
"@ctxpipe/aws-cdk": minor
---

feature!: **Models:** The knowledge plane has a decision model setting: `decisionModel` on AWS CDK, and the `DECISION_MODEL_*` settings on Docker Compose. Set it for each install, except an install whose model provider is on OpenRouter: that install has a default decision model through the same key. `cdk synth` fails when the model settings cannot serve the knowledge plane, and the message names the props to change. See [Decision model](https://docs.ctxpipe.ai/docs/self-hosting/models#decision-model).
